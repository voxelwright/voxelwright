// Shared world worker host & HTTP/stream endpoints extracted from engine/serve.ts (#1500).
import { randomUUID } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { Worker } from "node:worker_threads"
import { dirname, join } from "node:path"
import { MIME_TYPES } from "../http-util.ts"
import { PILLAR } from "../page/link.ts"
import { RULES_MOST } from "../rules/run.ts"
import { actTold, skinTold } from "../rules/figure.ts"
import { radioOf, SEATS } from "../rules/car-seats.ts"
import { type Hit, seenShots, type Shot } from "../rules/shots.ts"
import { door } from "../mind/door.ts"
import { text } from "../text.ts"
import { zoneOf } from "../anchor-zones.ts"
import { type CheckedValetAsk, valetAsk, VALET_ID, VALET_MOST, type ValetSent } from "./valet.ts"
import { Reader } from "./newest.ts"
import { skyKeeper } from "./sky.ts"
import {
  LOG, STATE, ECHO, NOW, HERE, SAID, LIVING, OFFERS, SHOWN, PLUGGED, BODIES, BLOW, GROUND, SHOTS, PACKED,
  ASKS_A_SECOND, LOG_MOST, HERE_WAITS, WAIT_MOST, BODIES_A_SECOND, SOCIALS_A_SECOND, SOCIAL_ACTIONS, SOCIAL_ACTOR_ID, FORBIDDEN_IDS, DRIVES_A_SECOND, TOPS_MOST,
  frame, words, kept, TALK, changed, compacted, allowed, stranger, cellsIn, whole, place, ID,
} from "./protocol.ts"
import { lives, reachesBuilt, unharming } from "./blast-reach.ts"
import { FOLD_APART, FOLD_LEAST, foldNext, folded, install, sweep } from "./fold.ts"
import { type Bad, framesIn, rewrite, setAside } from "./world-file.ts"
import { grow, none, shapeOf } from "../cell-boxes.ts"
import { mendable, mended, nearTo, type Stood, theirs } from "./mended.ts"
import type { ServerResponse, IncomingMessage, OutgoingHttpHeaders } from 'node:http'
import type { Posted as Voiced } from '../mind/door.ts'
import type { Answer as Thought, Handed } from '../mind/think.ts'
import type { Controls } from '../page/living/types.ts'
import type { Act } from '../page/act.ts'
import type { PassiveAnswer, Someone } from '../page/link.ts'
import type { SkyAsk, SkyRecord } from '../page/world-sky.ts'
import type { BuiltTag } from '../rules/built.ts'
import type { Vec3 } from '../rules/records.ts'
import type { AskSent, Stranger } from './protocol.ts'
import type { Send } from './studio.ts'
import type { Ask, Box, Frame, RealmKept, RuleKept, ThingKept } from './asks.ts'

// ── What a host is given (serve.ts) ─────────────────────────────────────

/** A core: the sha256 of its bytes, and the bytes. */
export interface CoreBuild { core: string; bytes: Buffer<ArrayBuffer> }
/** A plugin as it is on the disk (plugins.ts `found`): `world` and `page` are the hash of each side, '' without one; `error` is why it is not to be loaded. */
export interface PluginFound { name: string; world: string; page: string; guide: string; error?: string }
/** How a plugin's world side was taken in by a world's process: the version that is in, what rules may ask of it, how long it took (ms), and why a newer one was not taken. */
export interface PluginLoad { v: string; does: string[]; ms: number; error: string }
/** Where one arrives and the way one faces, radians. */
export interface Arrival { at: number[]; yaw: number; pitch?: number }
/** What this file reads of the server's ground (ground.ts `ground`): the pinned release, the packs that lie beside it (null: it has none), and its host. */
export interface ServerGround {
  release: string; /** The address of its pointer, and what that says. */ pointer: string; bytes: Buffer
  cache: string; /** It is read from an address, not from this disk. */ remote: boolean
  heroes: Uint8Array; landmarks: Uint8Array; tunnels: Uint8Array; rules: Uint8Array
  squares: Uint8Array | null; marks: Uint8Array | null; kerbs: Uint8Array | null; bridges: Uint8Array | null
  arrive: Arrival
  /** An object of its host's, asked for once however many worlds want it. */ fetchOnce: (url: string) => Promise<{ status: number; body: Uint8Array<ArrayBuffer> | null }>
}
/** What a page is told of the ground: all null in the generated town. */
export interface GroundWord { release: string | null; pointer: string | null; arrive: Arrival | null }
/** How a world with anchor zones heals (anchor-zones.ts `policyOf`), and what its zones remembered, as text. */
export interface AnchorsKept { policy: { enabled: boolean; regenTtlMs: number; maxCellsPerTick: number; compactIntervalMs: number }; kept: string | null }
/** A part of a look that a visitor sent and no thing has yet: it is thrown away at `until`, ms. */
export interface Staged { path: string; bytes: number; until: number }

/** What serve.ts gives the host of its worlds. */
export interface WorldHostContext {
  /** The id of the shared world itself, among the realms. */ HOME?: string
  /** The core as this server runs it now. */ getActiveBuild: () => CoreBuild
  getPlugins: () => PluginFound[]; pluginsDir: string
  /** Where the finer cells of looks are kept. */ fineDir: string
  ground: ServerGround | null
  /** How long a world's process waits for ground (ms), the most tiles it holds beside its players', and the most players with ground of their own. */ GROUND_WAIT: number; TILES_MOST: number; MOST: number
  /** The anchor zones of the world in a file, or null where nothing heals so; and where they are kept. */ anchorsFor: (worldFile: string) => AnchorsKept | null; anchorsFile: (worldFile: string) => string
  /** Writes a file whole, or leaves the old one. */ replace: (file: string, bytes: string | Uint8Array) => void
  send: Send
  HEADERS: OutgoingHttpHeaders; BODY_MOST: number
  /** What a model is told of the world. */ guide: () => string
  groundWord: () => GroundWord
  /** The frame that names the plugins with a page side. */ pluggedList: () => Frame
  /** How each plugin was last taken in, by its name: written here, read by the server. */ plugged: Map<string, PluginLoad>
  /** Keeps a staged part for good, or throws it away. */ forgetStage: (kept: string, commit: boolean) => void
  staged: Map<string, Staged>; STAGE_TTL: number
  /** What was said of the sky (`--sky`); true: that there is one. */ skyAsked?: SkyAsk | true | null
  /** How many minutes after it was made a hole closes; 0: never. */ mendsAfter?: number
  /** How long a car of the valet stays once left, and with nobody by it (s), and how many one may have a minute (rules/valet.ts). */ valet?: { left?: number; idle?: number; minute?: number }
}

// ── What is said to a world's process, and what it says ──────────────────

/** An ask as the world's process is sent it: a thing to be picked up goes with its name and grain, a visitor's shots with how far off built things stand (blast-reach.ts). */
type WorldAsk = Ask & { name?: string; grain?: 4 | 8; guard?: Record<number, number> }
/** An ask to be done: with the cells of the thing it is about, under a number if it is to be answered, and `then` the one that must follow it at once, or neither is done. */
interface Asking { ask: WorldAsk; rows?: number[]; id?: number; then?: { ask: WorldAsk; id?: number } }
/** A living thing that gets up where it last slept. */
interface Reviving { id: string; name: string; controls: Controls; rows: number[] }
/** Where a page says its body is. `judged`: it is a stranger's, and held to how fast anybody can go. */
interface HereTold { by: string; name: string; at: Vec3; yaw: number; judged?: boolean; travel?: number; skin?: string; act?: Act; seq?: number; emote?: { n: number; name: string; over?: number }; frame?: number[] }
/** What a seat does or asks (world.ts `seat`). */
interface SeatAsk { op: string; by: string; at?: number[]; to?: number[]; yaw?: number; text?: string; since?: number; within?: number }
/** What a rider says: that they get on or off, what the radio plays, or what the thing is to do. */
type DriveTold = { id: string; by?: string } & (
  | { on: boolean; seat?: string }
  | { radio: NonNullable<ReturnType<typeof radioOf>> }
  | { go: number; turn: number; rise: number; roll: boolean; jump: boolean; boost?: boolean; wetness?: number })
/** An anchor zone (anchor-zones.ts `zoneOf`). */
interface AnchorZone { id: string; name: string; owner: string; center: number[]; radius: number; createdAt: number }
type AnchorsAsk = { op: 'stats' } | { op: 'remove'; remove: string | undefined } | { op: 'add'; zone: AnchorZone }

/** What a world's process hears (world.ts `handle`), each known by its first key. With an `id` it is a question, and is answered under that number. */
export type ToWorld = Asking
  /** An edit that was done before the process began. `loose`: it is damage, and may be mended. */
  | { replay: ArrayLike<number>; built?: BuiltTag; loose: boolean }
  | { revive: Reviving } | { settle: { id: string; rows: number[]; at: number[]; grain?: number } } | { made: ThingKept }
  /** What the realm is, for those who live there. */
  | { called: { name: string; about: string; hour: number | null; rain: number | null; director: boolean; sky?: SkyRecord | null; arrive?: RealmKept['arrive'] } }
  /** A rule of the world's file as it starts, and what it and its people had kept; what people remembered of talk. */
  | { rule: RuleKept; kept?: unknown } | { talked: unknown }
  | { thought: Thought } | { voiced: boolean }
  /** An object of the release's host that it asked for (`wants`). */
  | { got: { n: number; status: number; body: Uint8Array<ArrayBuffer> | null } }
  | { mends: { n: number | undefined; built: Box[] } } | { mends: { /** How far its clock is moved on first, ms. */ on: number }; id: number }
  | { hits: { by: string; list: Hit[] } } | { nudge: true } | { drive: DriveTold; id?: number } | { here: HereTold; id: number | undefined }
  | { plugins: { name: string; v: string }[]; id: number } | { swap: Buffer; id: number } | { swapped: true; id: number } | { flushDamage: true; id: number }
  | { at: Vec3; id: number } | { look: { from: Vec3; to: Vec3 }; id: number } | { tops: { box: number[]; from: number }; id: number }
  | { act: { by: string; rule: string; id: string; phase: 'up' | 'down'; from: Vec3; to: Vec3 }; id: number }
  | { pick: { by: string; rule: string; id: string; pick: string }; id: number }
  | { passive: { by: string; on?: boolean; back?: true }; id: number } | { seat: SeatAsk; id: number }
  | { social: { by: string; actorId: string; action: string; seed: number; quiet: boolean; district?: string }; id: number }
  | { valet: CheckedValetAsk; id: number } | { anchors: AnchorsAsk; id: number }
  | { rules: true; id: number } | { city: true; id: number } | { grounds: true; id: number }

/** What every answer may be instead: why it was not done, and the HTTP status that says so. */
interface Answer { id?: number; error?: string; status?: number; plugged?: (PluginLoad & { name: string })[] }
/** What is answered, by the question. */
interface Answers {
  ask: { loose?: number; /** Whether the thing made lives. */ alive?: boolean }
  plugins: { plugged: (PluginLoad & { name: string })[] }
  /** The new core is ready for the world's history, or `error` says why not; and what the swap was, once it has that. */
  swap: { ready?: { error: string } }; swapped: { swapped: Swapped }
  flushDamage: { flushed: true }
  at: { kind: number; /** How high the ground's rule puts the land there. */ ground: number }
  look: { at: number[] | null; kind: number; far: number }
  /** By column, the first thing down it: how high it is (null: nothing) and its kind. */ tops: { high: (number | null)[]; kinds: number[] }
  /** Where the world has them, their eyes; `held`: not where they said. */ here: { at: number[] | null; held: boolean }
  act: object; pick: object; drive: object
  passive: PassiveAnswer
  /** Passed on to whoever asked as they are. */ seat: Record<string, unknown>; valet: Record<string, unknown>; city: { city: unknown }; social: { social: unknown }; mends: { mends: object }; grounds: { held: object | null }
  rules: { rules: { id: string; given?: boolean }[] }
  anchors: { stats?: object; added?: AnchorZone; promoted?: number; removed?: boolean }
}
/** The answer to a question. Where `error` is said the rest of it is not there, so whoever asked looks at that first. */
type Answered<Q extends keyof Answers> = Answers[Q] & Answer
/** What a swap of the core took: ms in all and to start the new one, what waited meanwhile, and the fires lit again. */
interface Swapped { instantiate: number; ms: number; held: number; relit: number; error: string }
/**
 * Questions waiting for the world's answer, by number. Whoever waits takes the answer for one to their own question
 * (`Answered`), and nothing checks that: the process answers under the number it was asked with.
 */
interface Waiting extends Omit<Map<number, (m: Answer) => void>, 'set'> { set(id: number, hear: (m: never) => void): unknown }

/** Each of some records, with the keys of all the others as ones it has not: which it is can then be asked by any key. */
type Apart<Each, Keys extends PropertyKey = Each extends unknown ? keyof Each : never> = Each extends unknown ? Each & { [K in Exclude<Keys, keyof Each>]?: undefined } : never
/** What a world's process says by itself (world.ts `parentPort.postMessage`), each known by its first key; and its answers, known by their number, which is looked at first: what was asked for stands beside it (`Answers`). */
export type FromWorld = Apart<
  | (Answer & { id: number })
  | { wants: { n: number; url: string } }
  /** What the anchor zones remember, and what the rules' people are and each rule keeps: text, to be written as it is. */
  | { anchorsKept: string } | { kept: string }
  | { compact: true }
  /** Mending: what have people built round `ask`; these boxes are mended; whether any wait. */
  | { mends: { ask?: Box; n?: number; mended?: Box[]; waiting?: boolean } }
  | { think: Handed }
  /** Of a world activity: passed on to every page as they are. */
  | { bulletin: object } | { extraction: object } | { minigame: object } | { director: object }
  /** An ask as it was done: to be kept, and told to every page. */
  | { echo: Ask }
  /** A rule gives someone a thing or takes it: only the server has its cells, so the ask starts there. */
  | { want: { hold?: { by: string; id: string }; put?: { by: string } } }
  /** An ask that was not done: which thing nobody need wait for any more. */
  | { refused: { by: string; why: string; hold?: string; thing?: string; gone?: string } }
  /** Which body of the core a living thing is now; 0: it has none. */
  | { living: { thing: string; body: number } }
  | { wreck: Wreck }
  /** What a plugin says to its page side: its state, something said once, or that it is gone. */
  | { page: { plugin: string; state?: unknown; once?: unknown; gone?: true } }
  /** A blow on someone at a page; what bodies can do and how fast the world goes; what rules offer and show. For pages, as they are. */
  | { blow: object } | { bodies: object } | { offers: object[] } | { shown: object[] }
  | { here: Someone } | { said: object }
  /** A step of the core: how many bodies move, burn and flow, whether something let go, its words for the log and of how things are now, and when it was. `of`: the car of the valet they are of. */
  | { counts: number[]; log: Uint32Array; state: Uint32Array; t: number; of?: string }
  | { ready: true }>
/** What a car was whose wreck lies about, by the body it had; or that the wreck is gone. */
type Wreck = { body: number; over: true } | { body: number; over?: undefined; low: number[]; size: number[]; panels: number; wheels: number; controls: Pick<Controls, 'scheme' | 'motor' | 'husk'> }

/** A world's process, by what is said to it and what it says. */
interface WorldThread {
  postMessage(m: ToWorld): void
  on(event: 'message', hear: (m: FromWorld) => void): unknown
  on(event: 'error', hear: (e: unknown) => void): unknown
  on(event: 'exit', hear: (code: number) => void): unknown
  terminate(): Promise<number>
}

// ── What a host keeps, and what it gives ─────────────────────────────────

/** A made thing as it is kept: its record, the box round its cells, and the place in the log (`at`) of the frame they came in. `cells` and `shape` are worked out when first asked for. */
interface ThingPlaced { record: ThingKept; box?: Box; at: number; cells?: number; shape?: Box[] | null }
/** A thing's cells in the frame it came in: as rows where it was a body from the start, else as the edit that laid them. */
type CellsKept = { edit: number[]; cells?: undefined } | { cells: number[]; edit?: undefined }
/** A thing that is being made, for which nothing is in the world yet. */
interface Coming { by: string; box?: Box; cells: number; lives: boolean }
/** One of what the log is to be made of: which frame it was, and the frame. */
type Left = [was: number, f: Frame]

/**
 * A request's body, parsed. It is taken for an object, and nothing in it is known until it is checked: a list, a number
 * or a text has none of the names that are asked for, and is turned away as an object without them is.
 */
interface Posted extends Record<string, unknown>, Voiced {
  /** An object, if it is there: anything else has none of its names either. */ emote?: Record<string, unknown> | null
}
/** The same of an ask, with what the door says of a stranger (door.ts): what they may have here, and where they are. */
type AskPosted = AskSent & { as?: Record<string, unknown> | null }
/** What a page made of the core it was told of. */
type CoreState = 'unconfirmed' | 'retrying' | 'applied' | 'failed'
/** `sectors` and `shadow`: the build each of its workers runs; `sequence`: the number of that word. */
interface CoreReport { receipt: string; state: CoreState; sequence?: number; sectors?: string; shadow?: string }
/** How many pages have made what of a world's core, and how many run which build in their workers. */
export interface CoreCounts extends Record<CoreState, number> { core: string; workers: Record<'sectors' | 'shadow', Record<string, number>> }

/** What `open` is given of a realm: its id, the file it is kept in, and what is said of it (written here as it changes). */
export interface RealmOpened { id: string; file: string; record: RealmKept }
type Searched = Pick<URL, 'searchParams'>
type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>
type Shower = (res: ServerResponse) => Promise<void>
type Finder = (url: Searched, res: ServerResponse) => Promise<void>
/** One open world. Most of it answers a request of the same name (`/world/<name>`) in full. */
export interface OpenWorld {
  /** Reads a request's body: null if it is more than `most` bytes, undefined if it is not JSON. */ body: (req: IncomingMessage, most: number) => Promise<Posted | null | undefined>
  readonly idle: boolean; readonly dead: boolean
  /** How many read its stream. */ readonly readers: number
  close(): Promise<void>
  guide: Shower; sky: Handler
  /** Has its process take in the plugins as they are now; answers how each went. */ plug: () => Promise<(PluginLoad & { name: string })[]>
  /** Tells every page that the core is another build. */ notifyCore(build: CoreBuild): void
  readonly coreVersion: string
  /** The bytes of the core of this version, or null if it is not the one this world told its pages of. */ coreBytes(version: string): CoreBuild['bytes'] | null
  coreStatus(): CoreCounts
  reportCore: Handler
  swap(bytes: CoreBuild['bytes']): Promise<{ /** How many kept edits were done again. */ edits: number; error?: string; /** How long it took, ms. */ all: number } & Partial<Swapped>>
  at: Finder; look: Finder; tops: Finder
  here: Handler; act: Handler; passive: Handler; pick: Handler
  /** `from` is a request's body, or its search. */ seat(op: string, from: Posted | null | undefined, res: ServerResponse): Promise<void>
  things(url: Searched, res: ServerResponse): void
  rules: Finder
  minds(url: Searched, res: ServerResponse): void
  mind: Handler
  realm(res: ServerResponse): void
  city: Shower; social: Handler
  /** `taken`: the id of the zone to take out. */ anchors(req: IncomingMessage, res: ServerResponse, taken?: string): Promise<void>
  mends: Handler; ground: Shower
  /** `from`: the first frame the page has not. */ stream(res: ServerResponse, from: number, packed?: boolean): void
  ask: Handler; valet: Handler; drive: Handler
}

/**
 * What a world's process is handed of the server's ground (ground.ts), or null for the generated town: the pinned
 * release, and everything that lies beside it for a core (world.ts gives it to bay.ts `hold`). What is not named here
 * never reaches the world, which then stands on another city than its pages: test/world-packs.mjs.
 */
export const groundHanded = (ground: ServerGround | null, { wait, most, players }: { /** How long ground is waited for, ms. */ wait: number; /** Tiles held beside the players'. */ most: number; players: number }) => ground && {
  release: ground.release, pointer: ground.pointer, bytes: ground.bytes, cache: ground.cache, remote: ground.remote,
  heroes: ground.heroes, squares: ground.squares, marks: ground.marks, kerbs: ground.kerbs, bridges: ground.bridges,
  landmarks: ground.landmarks, tunnels: ground.tunnels, rules: ground.rules, arrive: ground.arrive, wait, most, players,
}

export function createWorldHost(ctx: WorldHostContext) {
  const {
    HOME = 'home',
    getActiveBuild, getPlugins, pluginsDir, fineDir, ground, GROUND_WAIT, TILES_MOST, MOST,
    anchorsFor, anchorsFile, replace, send, HEADERS, BODY_MOST,
    guide, groundWord, pluggedList, plugged, forgetStage, staged, STAGE_TTL, skyAsked = null, mendsAfter = 0,
    valet = {},
  } = ctx

function open(of: RealmOpened): OpenWorld {
  const worldFile = of.file
  /** What the rules' people are and what each rule keeps, beside this world's file (#218). */
  const peopleFile = `${worldFile}.people.json`
  let world: OpenWorld | null = null
  mkdirSync(dirname(worldFile), { recursive: true })
  /** Questions waiting for the world's answer, by number. */
  const waiting: Waiting = new Map<number, (m: Answer) => void>()
  let questions = 0
  const anchorZones = anchorsFor(worldFile)
  let announcedBuild = getActiveBuild()
  // Mending (#2447, ../mends.ts): how long after, and when what the file holds was done at the latest.
  const mends = mendsAfter && !anchorZones ? { minutes: mendsAfter, since: existsSync(worldFile) ? statSync(worldFile).mtimeMs : Date.now() } : null
  const thread: WorldThread = new Worker(new URL('../world.ts', import.meta.url), { workerData: { valet, core: announcedBuild.bytes, plugins: pluginsDir, fineDir, anchorZones, mends, ground: groundHanded(ground, { wait: GROUND_WAIT, most: TILES_MOST, players: MOST }) } })
  // What was kept: the edits go back into the core in order, and the file is written again as those alone (bodies
  // that were in the air when the world last stopped are lost; where they came from is as they left it).
  const log: Frame[] = []
  /** How many more frames there are than those who read have been told of (`keep`). */
  let ahead = 0
  /** The made things, by id: each record, and where in the log the edit that is its cells is. */
  const things = new Map<string, ThingPlaced>()
  /**
   * What people did that is no made thing's: someone's edit, laid or dug, a rule's building (by its rule and id, until it
   * is taken down), the cells of a thing whose record went without them. Each {box, boxes}, the box round it and its
   * shape: nothing there is mended.
   */
  const stays = new Map<string, Stood[]>()
  const staying = (key: string, edit: number[]) => { const boxes: Box[] = shapeOf(edit), is: Stood = { box: boxes.reduce(grow, none()), boxes }, has = stays.get(key); if (has) has.push(is); else stays.set(key, [is]) }
  /** Living things a rider has told something since this process started (#245): until the world's process writes `controls.driven` into the record, which is what lasts (make.ts `asPut`). */
  const ridden = new Set<string>()
  /** Ids taken by asks the world has not yet done: two asks may not make the same thing. Each with who asked and how many cells it is, counted against what they may have (`as`). */
  const coming = new Map<string, Coming>()
  /** How many cells a made thing's rows fill: worked out once. */
  const cellsOf = (t: ThingPlaced) => (t.cells ??= cellsIn([0, 0, ...rowsOf(t)]))
  /** Ids of things an ask not yet done is taking out, taking up or making again in their place: a second such ask may not take the same thing (#245: two asks at once to make a thing in place of one were both taken, and two things stood where one had; a thing being picked up could be made again under the hand). Held from when an ask is taken to when the world's process says it is done, or refuses it. */
  const going = new Set<string>()
  /** The rules, by id, as last put; and what the realm is called. */
  const rules = new Map<string, RuleKept>()
  /** Ids of rules asked for that the world has not yet put in: they count towards the most a world may have. */
  const awaited = new Set<string>()
  let realm: RealmKept = { name: '', about: '' }
  /** The sky everyone here is under (sky.ts), where whoever started the server asked for one: said to who joins and when it changes, never kept among what was done. */
  let sky: ReturnType<typeof skyKeeper> | null = null
  /** Whether anything in it moves, burns or flows, as its process last said. */
  let moving = false
  /** Whether the world has a rule under the id for talk: the engine's own until the world's file says otherwise (its own rule put there, or the rule taken out). */
  let talks = true, given = false
  /** The world's process is told what the realm is called and is about (#264): its people, asked to think, are told where they live. Said when the world starts and when it changes. */
  // And its hour, if it says one: the world's process has the town's residents out by it, as every page there does.
  const called = () => thread.postMessage({ called: { name: realm.name ?? '', about: realm.about ?? '', hour: typeof realm.look?.hour === 'number' ? realm.look.hour : null, rain: typeof realm.look?.rain === 'number' ? realm.look.rain : null, director: realm.director === true, ...(sky ? { sky: sky.record } : {}), ...(realm.arrive ? { arrive: realm.arrive } : {}) } })
  /** The rows of a thing's cells: the edit it came with, kept once, in the log. */
  const rowsOf = (t: ThingPlaced) => { const was: CellsKept = JSON.parse(log[t.at].subarray(12).toString('utf8')); return was.cells ?? was.edit.slice(2) }
  /** That edit, or for a thing that lived the one its cells would be. */
  const editOf = (t: ThingPlaced): number[] => { const was: CellsKept = JSON.parse(log[t.at].subarray(12).toString('utf8')); return was.edit ?? [t.record.grain === 4 ? 3 : t.record.grain === 8 ? 4 : 1, was.cells.length / 5, ...was.cells] }
  /** The edit that empties the rows the world keeps for a thing (never rows an asker sends), and the box they fill in the world's cells. */
  const emptying = (t: ThingPlaced) => {
    const was = editOf(t), per = was[0] === 3 ? 4 : was[0] === 4 ? 8 : 1, box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
    const edit = was.slice()
    for (let k = 2; k < edit.length; k += 5) {
      edit[k + 4] = 0
      const lo = [Math.floor(edit[k] / per), Math.floor(edit[k + 2] / per), Math.floor(edit[k + 3] / per)], hi = [Math.floor((edit[k + 1] - 1) / per) + 1, lo[1] + 1, lo[2] + 1]
      for (let a = 0; a < 3; a++) { box[a] = Math.min(box[a], lo[a]); box[a + 3] = Math.max(box[a + 3], hi[a]) }
    }
    return { edit, box }
  }
  // A car of the valet (#2447, rules/valet.ts) lasts as long as someone plays with it: what the file holds of it alone
  // (its record with its cells, its coming and going) leaves the file soon after it goes, and a world that starts
  // again starts without them. `of`: which car a frame of the log is of.
  const PRUNE_AFTER = 60_000, frameOf = new WeakMap<Frame, string>(), cleared = new Set<string | undefined>()
  let pruning: NodeJS.Timeout | null = null
  const note = (ask: Ask, at: number) => {
    if (mends) {
      const built = ask.built ? `${ask.built.rule}/${ask.built.id}` : ''
      if (ask.built?.gone) stays.delete(built)
      else if (theirs(ask)) staying(built, ask.edit!)
      const went = ask.gone && !ask.edit && things.get(ask.gone)
      if (went && !lives(went.record) && !went.record.held) staying('', editOf(went))
    }
    if (ask.rule) { rules.set(ask.rule.id, ask.rule); awaited.delete(ask.rule.id); if (ask.rule.id === TALK.id) talks = true }
    else if (ask.unrule) { rules.delete(ask.unrule); if (ask.unrule === TALK.id) { talks = false; given = false } }
    else if (ask.realm) {
      realm = of.record = changed(realm, ask.realm)
      // An hour or a rain set for the realm by an ask is asked of its sky, which is what everyone here goes by.
      const { hour, rain } = ask.realm.look ?? {}
      if (sky && (typeof hour === 'number' || typeof rain === 'number')) sky.set({ ...(typeof hour === 'number' ? { hour } : {}), ...(typeof rain === 'number' ? { weather: rain > 0.3 ? 'rain' : 'clear' } : {}) })
      else called()
    }
    // Picked up, a thing's record says who holds it; put down, where it now stands, and its cells are the rows of that ask.
    else if (ask.hold !== undefined) { const t = things.get(ask.hold); if (t) t.record.held = ask.by; going.delete(ask.hold) }
    // (Done, `put` is the thing's id.)
    else if (ask.put !== undefined) { const t = things.get(ask.put as string); if (t) { delete t.record.held; if (ask.thing?.at) t.record.at = ask.thing.at; if (ask.box) t.box = ask.box; t.shape = null; t.at = at; if (ask.edit?.[0] === 3 || ask.edit?.[0] === 4) t.record.grain = ask.edit[0] === 3 ? 4 : 8; else delete t.record.grain } }
    else if (ask.gone) { things.delete(ask.gone); going.delete(ask.gone); if (VALET_ID.test(ask.gone)) { cleared.add(ask.gone); pruning ??= setTimeout(prune, PRUNE_AFTER).unref() } }
    // (With its cells a thing's record is whole.)
    else if (ask.thing && (ask.edit || ask.cells)) { things.set(ask.thing.id, { record: ask.thing as ThingKept, box: ask.box, at }); coming.delete(ask.thing.id) }
    else if (ask.thing && things.has(ask.thing.id)) Object.assign(things.get(ask.thing.id)!.record, ask.thing)
  }
  sweep(worldFile)
  if (existsSync(worldFile)) {
    const all = readFileSync(worldFile), bad: Bad[] = []
    for (const { kind, is, bad: some } of framesIn(all)) {
      if (some) { bad.push(some); continue }
      let k = is
      if (k?.ask && VALET_ID.test(k.ask.thing?.id ?? k.ask.gone ?? '')) k = null
      if (k) { if (k.edit) thread.postMessage({ replay: k.edit, built: k.ask?.built, loose: mendable(k.ask) }); if (k.ask) note(k.ask, log.length); log.push(frame(kind, log.length, k.payload)) }
    }
    // (Before the file is written anew, which leaves it out.)
    if (bad.length) console.error(`the file of ${of.id === HOME ? 'the shared world' : `the realm ${of.id}`} ${setAside(worldFile, all, bad)}`)
  }
  rewrite(worldFile, Buffer.concat(log))
  let logBytes = log.reduce((n, f) => n + f.length, 0)
  // Things that lived (#245: a record whose controls have a motor) get up again where they last slept: bodies are
  // not kept, and the edit that took their cells out is.
  // A thing that was in someone's hand when the world stopped is in nobody's now: it is put down where it was taken from.
  for (const t of things.values()) if (t.record.held) thread.postMessage({ settle: { id: t.record.id, rows: rowsOf(t), at: t.record.at, grain: t.record.grain } })
  for (const t of things.values()) if (t.record.controls?.motor) thread.postMessage({ revive: { id: t.record.id, name: t.record.name, controls: t.record.controls, rows: rowsOf(t) } })
  for (const t of things.values()) if (t.record.affordances || (t.record.behaviour as { affordances?: unknown } | undefined)?.affordances) thread.postMessage({ made: t.record })
  // The rules the world had are put in again, each as it was last put: their actors come back when each starts.
  let peopleKept: Record<string, unknown> = {}
  try { const read = JSON.parse(readFileSync(peopleFile, 'utf8')); if (read && typeof read === 'object' && !Array.isArray(read)) peopleKept = read } catch { /* none kept, or not readable: the rules start with nothing */ }
  // The engine's plugins first: a rule started again must find what it used (the world's process holds rules until they are in).
  let down = ''
  /** What each plugin's page side was last given, as a frame, by the plugin's name: for whoever joins. */
  const pluginStates = new Map<string, Frame>()
  const plug = async () => {
    const n = questions++
    const m = await new Promise<Answered<'plugins'>>((resolve) => {
      if (down) return resolve({ error: 'the world has stopped', plugged: [] })
      waiting.set(n, resolve)
      // One that is wrong on disk is asked for as the version that is in: it stays.
      thread.postMessage({ plugins: getPlugins().filter((p) => p.world && (!p.error || plugged.get(p.name)?.v)).map((p) => ({ name: p.name, v: p.error ? plugged.get(p.name)!.v : p.world })), id: n })
    })
    if (m.error) return []
    for (const l of m.plugged) plugged.set(l.name, { v: l.v, does: l.does, ms: l.ms, error: l.error })
    for (const name of [...pluginStates.keys()]) if (!getPlugins().some((p) => p.name === name)) pluginStates.delete(name)
    const list = pluggedList()
    for (const r of readers) r.tell(PLUGGED, list)
    return m.plugged
  }
  /** The first load of the plugins: the guide is not given out before it is done, or a model would be handed a guide without their lines. */
  const plugging = plug()
  if (skyAsked && of.id === HOME) sky = skyKeeper({ file: `${worldFile}.sky.json`, ask: skyAsked === true ? null : skyAsked, replace, told: (record: SkyRecord) => {
    called()
    // Not kept: it has the number the next kept one will have, as what a page is told beside the log does (`stream`).
    const f = frame(ECHO, log.length - ahead, json({ by: 'the world', realm: { look: { sky: record } } }))
    for (const r of readers) r.tell(ECHO, f)
  } })
  called()
  // What its people remembered of talk when the world last stopped (#264): kept beside the rules' people, under a name no rule can have.
  if (peopleKept['~talk']) thread.postMessage({ talked: peopleKept['~talk'] })
  for (const rule of rules.values()) thread.postMessage({ rule, kept: peopleKept[rule.id] })
  /** Which body of the core each living thing is now, by the thing's id: told to every page as it joins. */
  const living = new Map<string, number>()
  /** What each car was whose wreck lies about, by the body it had: told to every page as it joins (#2590). */
  const wrecks = new Map<number, Wreck>()
  /** Who reads the stream (newest.ts `Reader`): told in order all that is said once, and of where things are the newest. */
  const readers = new Set<Reader>()
  const show = (kind: number, payload: Buffer, n = 0) => { const f = frame(kind, n, payload); for (const r of readers) r.show(kind, f); return f }
  const tell = (kind: number, payload: Buffer) => { const f = frame(kind, 0, payload); for (const r of readers) r.tell(kind, f); return f }
  const json = (v: unknown) => Buffer.from(JSON.stringify(v))
  /** What someone's weapon fired, for whoever reads now: their pages draw it and play it. Never kept. */
  const relay = (by: string, shots: readonly Shot[]) => { const seen = seenShots(shots); if (seen.length) tell(SHOTS, json({ by, shots: seen })) }
  /** Where each person was last told to be, and when. */
  const told = new Map<string, { is: string; at: number }>()
  /** A rider is told of by their page and again by what they ride, ten times a second each: said just the same, it is said once a second, as a page needs to know they are still here (page/presence.ts). */
  const here = (who: Someone) => {
    const now = performance.now(), is = JSON.stringify(who), was = told.get(who.by)
    if (was?.is === is && now - was.at < 900) return
    if (who.gone) told.delete(who.by); else told.set(who.by, { is, at: now })
    show(HERE, Buffer.from(is))
  }
  // A receipt belongs to one notification on one live stream. No player IDs
  // or history are needed. Passive readers remain unconfirmed until they leave.
  const coreReports = new WeakMap<Reader, CoreReport>()
  function announceCore(reader: Reader) {
    const receipt = randomUUID()
    coreReports.set(reader, { receipt, state: 'unconfirmed' })
    reader.tell(PLUGGED, frame(PLUGGED, 0, json({ core: announcedBuild.core, receipt })))
  }
  /** What the rules offer people to do, as last said: a frame for whoever joins. */
  let extractionFrame: Frame | null = null
  let offered: Frame | null = null, showing: Frame | null = null, bodied: Frame | null = null
  /**
   * Something done, for good: into the log and the file, and to all who read. To a page that has joined, a frame's number may
   * go back but never skip (link.ts): folded, what was done can be more frames than it was, and the next is numbered on
   * from the last they heard (`ahead`).
   */
  const keep = (kind: number, payload: Buffer, of?: string) => {
    const n = log.length, f = frame(kind, n, payload), told = ahead ? frame(kind, n - ahead, payload) : f
    if (of) frameOf.set(f, of)
    log.push(f)
    logBytes += f.length
    try { appendFileSync(worldFile, f) } catch (e) { if (!closing || (e as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw e }
    for (const r of readers) r.tell(kind, told)
    foldSoon()
  }
  /** Takes out of the world's file, and of what a page that joins is sent, what heals have made worthless. Pages here already have done it all. */
  function prune() {
    pruning = null
    if (closing || down) return
    try { shorten(log.flatMap((f, i) => (cleared.has(frameOf.get(f)) ? [] : [[i, f]]))); cleared.clear() } catch (e) { console.error(`the cars that went were not taken out of the world's file: ${(e as Error).stack ?? e}`) }
  }
  function compact() {
    const began = performance.now(), had = log.length, bytes = logBytes, left = compacted(log)
    if (!left) return
    shorten(left)
    console.log(`the file of ${of.id === HOME ? 'the shared world' : `the realm ${of.id}`} was compacted: ${had} frames to ${log.length}, ${bytes} bytes to ${logBytes}, in ${(performance.now() - began).toFixed(0)} ms`)
  }
  /** What is sent for a frame of folded rows, to a page that can read it packed (fold.ts). */
  const packs = new WeakMap<Frame, Buffer>()
  const renumbered = (f: Frame, i: number): Frame => { const out = Buffer.from(f), car = frameOf.get(f), packed = packs.get(f); out.writeUInt32LE(i, 4); if (car) frameOf.set(out, car); if (packed) packs.set(out, packed); return out }
  /** How often the file was made shorter, so work begun on what it was is known for old; the fold under way; how big the file is to be for the next. */
  let shortened = 0, folding: NodeJS.Timeout | null = null, foldAt = FOLD_LEAST, stopFold: (() => Promise<number>) | null = null
  /** Has the file folded once it is as big as `foldAt`: what was done to its cells, as the last word on each (fold.ts). */
  function foldSoon(wait = FOLD_APART) {
    if (folding || closing || down || logBytes < foldAt) return
    // One that was not to be (the file was made shorter by someone else meanwhile) is tried again as soon as it may; one that failed, once there is more.
    folding = setTimeout(() => foldNow().then((done) => { if (done) foldAt = foldNext(logBytes) }, (e) => { foldAt = foldNext(logBytes); console.error(`the world's file was not folded: ${(e as Error).stack ?? e}`) }).finally(() => { folding = null; foldSoon() }), wait)
    folding.unref()
  }
  async function foldNow() {
    // (While it is being made shorter by what was mended it is about to be another file. What waits for that goes out of it here.)
    if (closing || down || shorter?.running) return false
    const began = performance.now(), turn = shortened, count = log.length, bytes = logBytes
    const lent = shorter?.lend(), work = folded({ core: announcedBuild.bytes, file: worldFile, bytes, count, mended: lent?.boxes, own: log.flatMap((f, i) => (frameOf.has(f) ? [i] : [])) })
    stopFold = work.stop
    try {
      // (Made shorter by someone else meanwhile, it is another file, and what was read of it may be neither.)
      const made = await work.done.catch((e) => { if (turn === shortened) throw e })
      if (!made || closing || down || turn !== shortened) return false
      const { frames, was } = made, now = new Map<number, number>()
      was.forEach((old, i) => { if (old >= 0) { now.set(old, i); const car = frameOf.get(log[old]); if (car) frameOf.set(frames[i], car) } if (made.packs[i]) packs.set(frames[i], made.packs[i]) })
      // What was done meanwhile goes behind it, and it takes the old one's place, all at once.
      const kept = frames.length, tail = log.slice(count).map((f, i) => renumbered(f, kept + i))
      install(made, Buffer.concat(tail), worldFile)
      lent?.took()
      relog([...frames, ...tail], (at: number) => (at < count ? now.get(at)! : at - count + kept), (n: number) => n - count + kept)
    } finally { stopFold = null; rmSync(work.into, { force: true }); shorter?.on(0) }
    console.log(`the file of ${of.id === HOME ? 'the shared world' : `the realm ${of.id}`} was folded: ${count} frames, ${bytes} bytes, and now ${log.length}, ${logBytes} bytes, in ${(performance.now() - began).toFixed(0)} ms`)
    return true
  }
  /** Has the world's file, and what a page that joins is sent, be these frames of it alone: [which it was, the frame]. */
  function shorten(left: Left[]) {
    const now = new Map(left.map(([was], i) => [was, i]))
    const next = left.map(([, f], i) => renumbered(f, i))
    replace(worldFile, Buffer.concat(next))
    // (A thing's cells are a frame of its own, which is never cut: it is only somewhere else now.)
    relog(next, (at) => now.get(at)!, (n: number) => { let of = 0; while (of < left.length && left[of][0] < n) of++; return of })
  }
  /**
   * What was done is these frames now, as the world's file already is; `where`: the place of a frame that was at a place;
   * `first`: how many of them the first so many of the old ones are.
   */
  function relog(next: Frame[], where: (at: number) => number, first: (n: number) => number) {
    shortened++
    shorter?.renumbered(first)
    ahead = Math.max(0, next.length - (log.length - ahead))
    for (const t of things.values()) t.at = where(t.at)
    log.length = 0
    for (const f of next) log.push(f)
    logBytes = log.reduce((n, f) => n + f.length, 0)
  }
  /** The file made shorter by what has been mended (if it is to be folded as well, that is done in between), and whether the world's process has places it has not yet tried to mend. */
  const shorter = mends && mended({
    log, file: worldFile, own: (f: Frame) => frameOf.has(f), renumbered, relog, turn: () => shortened, folding: () => !!stopFold,
    became: (f: Frame, out: Frame) => { const car = frameOf.get(f); if (car) frameOf.set(out, car) },
    rested() { if (stopFold) return; clearTimeout(folding!); folding = null; foldSoon(0) },
    say: (what: string) => console.log(`the file of ${of.id === HOME ? 'the shared world' : `the realm ${of.id}`} ${what}`),
  })
  let mendsWait = false
  const heardMends = ({ ask, n, mended: boxes, waiting }: Extract<FromWorld, { mends: object }>['mends']) => {
    if (ask) {
      const stand = [...things.values()].filter((t) => !lives(t.record) && !t.record.held).map((t) => ({ box: t.box ??= emptying(t).box, get boxes() { return t.shape ??= shapeOf(editOf(t)) } }))
      thread.postMessage({ mends: { n, built: nearTo(ask, [...stand, ...[...stays.values()].flat()]) } })
    }
    if (boxes) shorter!.done(boxes)
    if (waiting !== undefined) mendsWait = waiting
  }
  const minds = door({ send, answer: (thought) => thread.postMessage({ thought }), voiced: (voiced) => {
    thread.postMessage({ voiced })
    // People answer by default (#264): when someone's model first comes to answer, a world that has not put a rule of its own under that id, or taken it out, is given the engine's. It is not in the world's file: it is whatever the engine has now. Until then a world runs nothing it did not ask for.
    if (voiced && talks && !rules.has(TALK.id) && !given) { given = true; thread.postMessage({ rule: TALK }) }
  } })
  thread.on('message', (m) => {
    // An object of an address's release the world's process has not on disk (#526): asked of the host once for every world here.
    if (m.wants) return void ground!.fetchOnce(m.wants.url).then((got) => { if (!down) thread.postMessage({ got: { n: m.wants.n, ...got } }) })
    if (m.id !== undefined) { waiting.get(m.id)?.(m); waiting.delete(m.id); return }
    // What the anchor zones remember (#226), written beside the world's file; and the file compacted after heals.
    if (m.anchorsKept !== undefined) { try { replace(anchorsFile(worldFile), m.anchorsKept) } catch (e) { console.error(`the anchor zones were not kept: ${e}`) } return }
    if (m.compact) { try { compact() } catch (e) { console.error(`the world's file was not compacted: ${(e as Error).stack ?? e}`) } return }
    if (m.mends) return heardMends(m.mends)
    // An actor was asked to think (#264): handed to whoever voices this world. This server runs no model.
    if (m.think) return minds.think(m.think)
    if (m.bulletin || m.extraction || m.minigame || m.director) {
      const update = tell(PILLAR, json(m))
      if (m.extraction) extractionFrame = update
      return
    }
    if (m.echo) {
      const parts = m.echo.thing?.controls?.fine
      if (Array.isArray(parts)) for (const part of parts) forgetStage(part?.kept, true)
      const named = m.echo.thing?.id ?? m.echo.gone ?? ''
      note(m.echo, log.length); return keep(ECHO, Buffer.from(JSON.stringify(m.echo)), VALET_ID.test(named) ? named : undefined) }
    // A rule gives someone a thing or takes it from them: the cells are here, so the ask starts here.
    if (m.want) { const t = m.want.hold && things.get(m.want.hold.id); if (t && !t.record.held && !t.record.controls?.motor && !going.has(m.want.hold!.id)) going.add(m.want.hold!.id), thread.postMessage({ ask: { by: m.want.hold!.by, hold: m.want.hold!.id, name: t.record.name, grain: t.record.grain }, rows: rowsOf(t) }); else if (m.want.put) thread.postMessage({ ask: { by: m.want.put.by, put: true } }); return }
    // A hold the world's process would not do: the thing is nobody's to wait for any more.
    if (m.refused) { if (m.refused.hold !== undefined) going.delete(m.refused.hold); if (m.refused.thing) coming.delete(m.refused.thing); if (m.refused.gone) going.delete(m.refused.gone); return }
    // What the rules' people are and what each rule keeps (#218): beside the world's file, whole each time, so a
    // restart finds them where they stood. Written to one side and moved into place: a stop half way leaves the old one.
    if (m.kept !== undefined) { try { writeFileSync(`${peopleFile}.part`, m.kept); renameSync(`${peopleFile}.part`, peopleFile) } catch (e) { console.error(`the rules' people were not kept: ${e}`) } return }
    // Which body a living thing is: for whoever reads now, and kept here for whoever joins.
    if (m.living) { if (m.living.body) living.set(m.living.thing, m.living.body); else living.delete(m.living.thing); tell(LIVING, json(m.living)); return }
    // What a car was that broke: every page here saw it, so only who joins is told.
    if (m.wreck) { if (m.wreck.over) wrecks.delete(m.wreck.body); else wrecks.set(m.wreck.body, m.wreck); return }
    // What a plugin says to its page side: for whoever reads now, and its state kept here for whoever joins.
    if (m.page) { const f = tell(PLUGGED, json(m.page)); if (m.page.state !== undefined) pluginStates.set(m.page.plugin, f); else if (m.page.gone) pluginStates.delete(m.page.plugin); return }
    // What rules offer people to do: for whoever reads now, and kept here for whoever joins.
    // What bodies can do and how fast the world goes (rules/bodies.ts): for whoever reads now, and kept for whoever joins.
    // A blow on someone at a page (rules/blows.ts): for whoever reads now; their own page acts on it, and keeps the health it costs. Never kept, and never passed over: nothing says it again.
    if (m.blow) { tell(BLOW, json(m.blow)); return }
    if (m.bodies) { bodied = tell(BODIES, json(m.bodies)); return }
    if (m.offers) { offered = tell(OFFERS, json(m.offers)); return }
    if (m.shown) { showing = show(SHOWN, json(m.shown)); return }
    // Where people are and what they say goes to whoever is reading now, and is not kept.
    if (m.here) return here(m.here)
    if (m.said) { tell(SAID, json(m.said)); return }
    if (!m.counts) return
    moving = m.counts[0] + m.counts[1] + m.counts[2] > 0
    if (m.log.length) keep(LOG, words(m.counts, m.log), m.of)
    // Its number is when the world's step was that it is of: the server's clock in ms, the low 32 bits, and never 0.
    show(STATE, words(m.counts, m.state), m.t >>> 0 || 1)
  })
  let closing = false
  foldSoon(0)
  const settleWaiting = (why = 'the world has stopped') => {
    for (const [id, resolve] of [...waiting]) {
      waiting.delete(id)
      resolve({ id, error: why, status: 503, plugged: [] })
    }
  }
  const died = (why: unknown) => {
    if (down) return
    down = String(why || 'the world stopped')
    moving = false
    console.error(`the world stopped: ${down}`)
    settleWaiting('the world has stopped')
    for (const r of [...readers]) r.res.end()
    readers.clear()
    minds.close()
    sky?.close()
  }
  thread.on('error', (e) => died(e))
  thread.on('exit', (code) => { if (!closing) died(`the world thread exited (${code})`) })
  let asked = 0, since = Date.now(), seated = 0, seatedSince = Date.now(), driven = 0, drivenSince = Date.now(), socialed = 0, socialSince = Date.now()
  const body: OpenWorld['body'] = async (req, most) => { const parts: Buffer[] = []; let size = 0; for await (const chunk of req) { size += chunk.length; if (size > most) return null; parts.push(chunk) } try { return JSON.parse(Buffer.concat(parts).toString('utf8')) } catch { return undefined } }
  world = {
    body,
    /** Whether nobody reads it, nothing waits for its answer, nothing in it moves and (the shared city) nothing waits to be mended — or its thread died: it may then be stopped or restarted. */
    get idle() { return !!down || (readers.size === 0 && waiting.size === 0 && !moving && !shorter?.busy && !(mendsWait && of.id === HOME)) },
    /** Whether this world's worker thread has died and must be replaced before handling new requests. */
    get dead() { return !!down && !closing },
    get readers() { return readers.size },
    /** Stops it: what waits is answered first, whoever reads is hung up on, and the process ends. What was done to it is in its file. */
    async close() {
      const workerAlive = !down
      closing = true
      // (Nothing puts another file in the place of the world's from here on, and nothing is left beside it.)
      await Promise.all([shorter?.close(), stopFold?.()])
      if (!down) down = 'this realm has been stopped'
      for (let i = 0; i < 40 && waiting.size; i++) await new Promise((r) => setTimeout(r, 50))
      if (workerAlive) {
        const fid = questions++
        await Promise.race([
          new Promise<Answered<'flushDamage'>>((resolve) => { waiting.set(fid, resolve); thread.postMessage({ flushDamage: true, id: fid }) }),
          new Promise((r) => setTimeout(r, 1000)),
        ])
        waiting.delete(fid)
      }
      settleWaiting('this realm has been stopped')
      for (const r of readers) r.res.end()
      readers.clear()
      minds.close()
      sky?.close()
      await thread.terminate()
    },
    guide: async (res) => { await plugging; send(res, 200, guide()) },
    /** The sky everyone here is under: as it is now, or changed (the door lets only an admin ask, door.ts `sky`). */
    async sky(req, res) {
      if (!sky) return send(res, 404, 'this world has no sky of its own')
      if (req.method === 'POST') {
        const why = sky.set(await body(req, 1024))
        if (why) return send(res, 400, why)
      }
      send(res, 200, JSON.stringify(sky.now()), MIME_TYPES['.json'])
    },
    plug,
    notifyCore(build) {
      announcedBuild = build
      for (const reader of readers) announceCore(reader)
    },
    get coreVersion() { return announcedBuild.core },
    coreBytes(version) {
      return announcedBuild.core === version ? announcedBuild.bytes : null
    },
    coreStatus() {
      const counts: CoreCounts = { core: announcedBuild.core, unconfirmed: 0, retrying: 0, applied: 0, failed: 0,
        workers: { sectors: {}, shadow: {} } }
      for (const reader of readers) {
        const report = coreReports.get(reader)
        if (!report) continue
        counts[report.state]++
        for (const name of ['sectors','shadow'] as const) {
          const build = report[name] ?? 'unknown'
          counts.workers[name][build] = (counts.workers[name][build] ?? 0) + 1
        }
      }
      return counts
    },
    async reportCore(req, res) {
      const reply = await body(req, 320)
      if (typeof reply?.receipt !== 'string' || !['retrying', 'applied', 'failed'].includes(reply.state as string)) return send(res, 400, 'invalid core report')
      const workerUpdate = reply.sequence !== undefined || reply.sectors !== undefined || reply.shadow !== undefined
      const valid = (value: unknown) => typeof value === 'string' && /^(?:[a-f0-9]{64}|stock|other|idle|pending|failed|mixed)$/.test(value)
      if (workerUpdate && (reply.state !== 'applied' || !Number.isSafeInteger(reply.sequence) || (reply.sequence as number) < 1
        || !valid(reply.sectors) || !valid(reply.shadow))) return send(res, 400, 'invalid worker builds')
      for (const reader of readers) {
        const report = coreReports.get(reader)
        if (report?.receipt !== reply.receipt) continue
        // A slow progress message must not undo a final result.
        if (report.state !== reply.state && report.state !== 'unconfirmed' && report.state !== 'retrying') break
        if (workerUpdate && (reply.sequence as number) > (report.sequence ?? 0)) {
          report.sequence = reply.sequence as number
          report.sectors = reply.sectors as string
          report.shadow = reply.shadow as string
        }
        report.state = reply.state as CoreState
        return send(res, 200, '{}', MIME_TYPES['.json'])
      }
      return send(res, 409, 'core notification no longer pending')
    },
    /** Load this snapshot in the running world and replay the kept edits. */
    async swap(bytes) {
      if (down) return { edits: 0, error: 'the world has stopped', all: 0 }
      const began = performance.now(), first = questions++, n = questions++
      // The world's process stops its core and starts the new one, and says when it has: everything the old core
      // logged has reached this process by then (it was said first), so the history sent back is whole. Anything
      // asked meanwhile waits in the world's process until its history is in, and is done once, after.
      const ready = await new Promise<Answered<'swap'>>((resolve) => { waiting.set(first, resolve); thread.postMessage({ swap: bytes, id: first }) })
      if (ready.error || ready.ready?.error) return { edits: 0, error: ready.error || ready.ready!.error, all: Number((performance.now() - began).toFixed(1)) }
      let edits = 0
      for (const f of log) { const k = kept(f.readUInt32LE(0), f.subarray(12)); if (k?.edit) { thread.postMessage({ replay: k.edit, built: k.ask?.built, loose: mendable(k.ask) }); edits++ } }
      for (const t of things.values()) if (t.record.controls?.motor) thread.postMessage({ revive: { id: t.record.id, name: t.record.name, controls: t.record.controls, rows: rowsOf(t) } })
      const m = await new Promise<Answered<'swapped'>>((resolve) => { waiting.set(n, resolve); thread.postMessage({ swapped: true, id: n }) })
      if (m.error) return { edits, error: m.error, all: Number((performance.now() - began).toFixed(1)) }
      return { edits, ...m.swapped, all: Number((performance.now() - began).toFixed(1)) }
    },
    /** What a cell is, asked of the world itself. */
    async at(url, res) {
      const at = ['x', 'y', 'z'].map((k) => Number(url.searchParams.get(k)))
      if (down) return send(res, 503, 'the world has stopped')
      if (!place(at)) return send(res, 400, 'a place is x, y and z, whole numbers of cells')
      const id = questions++
      const m = await new Promise<Answered<'at'>>((resolve) => { waiting.set(id, resolve); thread.postMessage({ at, id }) })
      if (m.error) return send(res, 503, m.error)
      send(res, 200, JSON.stringify({ kind: m.kind, material: m.kind & 15, colour: m.kind >> 8, rubble: (m.kind & 16) !== 0, ground: m.ground }), MIME_TYPES['.json'])
    },
    /** The first thing along a line, asked of the world itself. */
    async look(url, res) {
      const [x, y, z, dx, dy, dz] = ['x', 'y', 'z', 'dx', 'dy', 'dz'].map((k) => Number(url.searchParams.get(k)))
      if (down) return send(res, 503, 'the world has stopped')
      if (!place([x, y, z]) || ![dx, dy, dz].every(Number.isFinite) || !(Math.hypot(dx, dy, dz) > 0)) return send(res, 400, 'a look is from x, y and z (whole cells) along dx, dy and dz')
      const id = questions++
      const m = await new Promise<Answered<'look'>>((resolve) => { waiting.set(id, resolve); thread.postMessage({ look: { from: [x + 0.5, y + 0.5, z + 0.5], to: [dx, dy, dz] }, id }) })
      if (m.error) return send(res, 503, m.error)
      send(res, 200, JSON.stringify({ at: m.at, kind: m.kind, material: m.kind & 15, colour: m.kind >> 8, rubble: (m.kind & 16) !== 0, far: m.far }), MIME_TYPES['.json'])
    },
    /** The first thing down every column of a rectangle, asked of the world itself in one go. */
    async tops(url, res) {
      const [x0, z0, x1, z1, y] = ['x0', 'z0', 'x1', 'z1', 'y'].map((k) => Number(url.searchParams.get(k)))
      if (down) return send(res, 503, 'the world has stopped')
      if (![x0, z0, x1, z1, y].every((v) => whole(v)) || !(x0 < x1 && z0 < z1) || (x1 - x0) * (z1 - z0) > TOPS_MOST) return send(res, 400, `tops are of a rectangle x0, z0 to x1, z1 (not included) of at most ${TOPS_MOST} columns, looked for down from y`)
      const id = questions++
      const m = await new Promise<Answered<'tops'>>((resolve) => { waiting.set(id, resolve); thread.postMessage({ tops: { box: [x0, z0, x1, z1], from: y }, id }) })
      if (m.error) return send(res, 503, m.error)
      send(res, 200, JSON.stringify({ high: m.high, material: m.kinds.map((k) => k & 15) }), MIME_TYPES['.json'])
    },
    /** Where a page's own body is: the world tells everyone, and keeps it for five seconds. */
    async here(req, res) {
      const b = await body(req, 1024)
      const by = text(b?.by, 24)
      if (by.includes('/')) return send(res, 400, 'a name with "/" in it is an actor of a rule: use another')
      if (!b || !by || !Array.isArray(b.at) || b.at.length !== 3 || !b.at.every((v) => Number.isFinite(v) && Math.abs(v) < 2 ** 30) || !Number.isFinite(b.yaw ?? 0)) return send(res, 400, 'where you are is {by, at: [x, y, z], yaw}')
      // Their own up, if it is not the world's: a turn, made a unit one here.
      const q = Array.isArray(b.frame) && b.frame.length === 4 && b.frame.every(Number.isFinite) ? b.frame : null, long = q ? Math.hypot(...q) : 0
      // The page's number for this telling, so that one overtaken on the way is known for old.
      // (A page built before the numbering says none: the world shows where it stands and no emote of its.)
      if (b.seq !== undefined && !(Number.isSafeInteger(b.seq) && (b.seq as number) >= 0)) return send(res, 400, 'number each telling: "seq" is a whole number that grows with each one, as Date.now() does')
      // The emote their figure is doing, if any: which one, the number it was started under, and which of a rule's moves the page has played through. The world says whether it is one.
      const emote = Number.isSafeInteger(b.emote?.n) && typeof b.emote!.name === 'string' ? { n: b.emote!.n as number, name: text(b.emote!.name, 40), ...(Number.isSafeInteger(b.emote!.over) ? { over: b.emote!.over as number } : {}) } : null
      // The body they wear, said now and then (page/presence.ts): what is no such name is as if it were not said.
      const skin = skinTold(b.skin)
      // What their figure is doing, with every telling for as long as it does it.
      const act = actTold(b.act)
      // A stranger's (the door says which) is held to how fast anybody can go, and answered with where the world has them
      // (rules/honest-place.ts): `at`, their eyes, and `held` if that is not where they say. A world too busy to say does not keep them waiting.
      const judged = b.stranger === true, id = judged ? questions++ : undefined
      const answered = judged ? new Promise<Answered<'here'> | null>((resolve) => { const timer = setTimeout(() => { waiting.delete(id!); resolve(null) }, HERE_WAITS); waiting.set(id!, (m: Answered<'here'>) => { clearTimeout(timer); resolve(m) }) }) : null
      thread.postMessage({ id, here: { by, ...(judged ? { judged, ...(Number.isSafeInteger(b.travel) && (b.travel as number) >= 0 ? { travel: b.travel as number } : {}) } : {}), name: text(b.name, 24) || by, at: b.at as Vec3, yaw: (b.yaw as number | null | undefined) ?? 0, ...(skin ? { skin } : {}), ...(act && b.seq !== undefined ? { act } : {}), ...(b.seq !== undefined ? { seq: b.seq as number } : {}), ...(emote && b.seq !== undefined ? { emote } : {}), ...(long > 1e-6 ? { frame: q!.map((v: number) => Number((v / long).toFixed(4))) } : {}) } })
      const has = await answered
      send(res, 202, has?.at ? JSON.stringify({ at: has.at, ...(has.held ? { held: true } : {}) }) : '{}', MIME_TYPES['.json'])
    },
    /** Someone does something a rule offers (rules/hands.ts): the rule hears it, with what the aim met. */
    async act(req, res) {
      if (down) return send(res, 503, 'the world has stopped')
      const b = await body(req, 1024), by = text(b?.by, 24), three = (a: unknown, most: number): a is Vec3 => Array.isArray(a) && a.length === 3 && a.every((v) => Number.isFinite(v) && Math.abs(v) <= most)
      if (!b || !by || by.includes('/')) return send(res, 400, 'say who you are: "by"')
      if (typeof b.rule !== 'string' || typeof b.id !== 'string' || b.rule.length > 24 || b.id.length > 24) return send(res, 400, 'which thing is done is "rule" and "id", as it was offered')
      if (!three(b.from, 2 ** 30) || !three(b.to, 1e6) || !b.to.some((v: number) => v !== 0)) return send(res, 400, 'an aim is "from": [x, y, z] (the eyes) and "to": [dx, dy, dz] (the way they look)')
      const id = questions++
      const { error, status } = await new Promise<Answered<'act'>>((resolve) => { waiting.set(id, resolve); thread.postMessage({ act: { by, rule: b.rule as string, id: b.id as string, phase: b.phase === 'up' ? 'up' : 'down', from: b.from as Vec3, to: b.to as Vec3 }, id }) })
      if (error) return send(res, status || 409, error)
      send(res, 202, '{"done":true}', MIME_TYPES['.json'])
    },
    /** Passive mode (#2447, rules/passive.ts): someone goes passive, leaves it, or is back from the hospital. */
    async passive(req, res) {
      if (down) return send(res, 503, 'the world has stopped')
      const b = await body(req, 256), by = text(b?.by, 24)
      if (!b || !by || by.includes('/')) return send(res, 400, 'say who you are: "by"')
      if ((b.on === undefined) === (b.back === undefined) || (b.on !== undefined && typeof b.on !== 'boolean') || (b.back !== undefined && b.back !== true)) return send(res, 400, 'passive mode is "on": true or false, or "back": true')
      const id = questions++
      const { error, status, ...m } = await new Promise<Answered<'passive'>>((resolve) => { waiting.set(id, resolve); thread.postMessage({ passive: { by, ...(b.back ? { back: true } : { on: b.on as boolean }) }, id }) })
      if (error) return send(res, status || 409, error)
      send(res, 200, JSON.stringify({ passive: m.passive, ...(m.ends ? { ends: m.ends } : {}), ...(m.wait ? { wait: m.wait } : {}) }), MIME_TYPES['.json'])
    },
    /** Someone picks from a choice a rule shows them (rules/hands.ts): the rule hears which. */
    async pick(req, res) {
      if (down) return send(res, 503, 'the world has stopped')
      const b = await body(req, 1024), by = text(b?.by, 24)
      if (!b || !by || by.includes('/')) return send(res, 400, 'say who you are: "by"')
      if (![b.rule, b.id, b.pick].every((v) => typeof v === 'string' && v.length <= 24)) return send(res, 400, 'a pick is "rule" and "id" (what is shown) and "pick" (which of its picks)')
      const id = questions++
      const { error, status } = await new Promise<Answered<'pick'>>((resolve) => { waiting.set(id, resolve); thread.postMessage({ pick: { by, rule: b.rule as string, id: b.id as string, pick: b.pick as string }, id }) })
      if (error) return send(res, status || 409, error)
      send(res, 202, '{"done":true}', MIME_TYPES['.json'])
    },
    /** Something a body does or asks (world.ts `seat`): the world answers. */
    // (Not JSON, `from` is undefined: it has no `by` either, and goes no further than that.)
    async seat(op, from: Posted | null, res) {
      if (down) return send(res, 503, 'the world has stopped')
      if (from === null) return send(res, 413, 'too much')
      const now = Date.now()
      if (now - seatedSince > 1000) { seatedSince = now; seated = 0 }
      if (++seated > BODIES_A_SECOND) return send(res, 429, 'too many requests: wait a second')
      const by = text(from?.by, 24)
      if (!by) return send(res, 400, 'say who you are: "by" is your name, up to 24 characters')
      if (by.includes('/')) return send(res, 400, 'a name with "/" in it is an actor of a rule: use another')
      const m: SeatAsk = { op, by }
      if (op === 'join' && from.at !== undefined) { if (!Array.isArray(from.at) || from.at.length !== 2 || !from.at.every((v) => whole(v))) return send(res, 400, 'a place to join at is [x, z], whole cells'); m.at = from.at }
      if (op === 'walk') { if (!Array.isArray(from.to) || from.to.length !== 2 || !from.to.every((v) => whole(v))) return send(res, 400, 'where to walk is "to": [x, z], whole cells'); m.to = from.to }
      if (op === 'turn') { if (!Number.isFinite(from.yaw) || Math.abs(from.yaw as number) > 100) return send(res, 400, 'a turn is "yaw": radians from north towards east'); m.yaw = from.yaw as number }
      if (op === 'say') { m.text = text(from.text, 200); if (!m.text) return send(res, 400, 'what you say is "text": up to 200 characters') }
      if (op === 'around') { m.since = Number(from.since) || 0; m.within = Number(from.within) || 0 }
      const id = questions++
      const { id: _, error, status, ...answer } = await new Promise<Answered<'seat'>>((resolve) => { waiting.set(id, resolve); thread.postMessage({ seat: m, id }) })
      if (error) return send(res, status || 409, error)
      send(res, 200, JSON.stringify(answer), MIME_TYPES['.json'])
    },
    /** The made things: every record without its cells, or one with them. */
    things(url, res) {
      const id = url.searchParams.get('id')
      if (id === null) return send(res, 200, JSON.stringify([...things.values()].map((t) => t.record)), MIME_TYPES['.json'])
      const t = things.get(id)
      if (!t) return send(res, 404, 'no thing of that id is in the world')
      // Its cells are the rows of the edit it came with, kept once, in the log.
      const echo = JSON.parse(log[t.at].subarray(12).toString('utf8'))
      send(res, 200, JSON.stringify({ ...t.record, cells: echo.cells ?? echo.edit.slice(2), ...(ridden.has(id) ? { ridden: true } : {}) }), MIME_TYPES['.json'])
    },
    /** How each rule is doing, asked of the world's process; or one rule with its source. And what the realm is. */
    async rules(url, res) {
      const id = url.searchParams.get('id')
      if (id !== null) return rules.has(id) ? send(res, 200, JSON.stringify(rules.get(id)), MIME_TYPES['.json']) : id === TALK.id && talks ? send(res, 200, JSON.stringify(TALK), MIME_TYPES['.json']) : send(res, 404, 'no rule of that id is in the world')
      if (down) return send(res, 503, 'the world has stopped')
      const n = questions++
      const m = await new Promise<Answered<'rules'>>((resolve) => { waiting.set(n, resolve); thread.postMessage({ rules: true, id: n }) })
      if (m.error) return send(res, m.status || 503, m.error)
      // The rule the engine gives every world (talk) is not one of the world's own: listed only when asked for.
      send(res, 200, JSON.stringify(url.searchParams.has('given') ? m.rules : m.rules.filter((r) => !r.given)), MIME_TYPES['.json'])
    },
    /** A helper that voices this world asks what its people were asked to think, and answers (mind/door.ts). */
    minds: (url, res) => (down ? send(res, 503, 'the world has stopped') : minds.take(url, res)),
    mind: async (req, res) => { const b = await body(req, 4096); return down ? send(res, 503, 'the world has stopped') : minds.mind(b, res) },
    realm: (res) => send(res, 200, JSON.stringify({ ...realm, ...(sky ? { look: { ...realm.look, sky: sky.record } } : {}), ...(ground && !realm.arrive ? { arrive: groundWord().arrive } : {}), rules: [...rules.keys()] }), MIME_TYPES['.json']),
    /** Live living-city telemetry snapshot (#164): heat, witnesses, crowd mood, Smart Objects, directorBrief. */
    async city(res) {
      if (down) return send(res, 503, 'the world has stopped')
      const id = questions++
      const m = await new Promise<Answered<'city'>>((resolve) => { waiting.set(id, resolve); thread.postMessage({ city: true, id }) })
      if (m.error) return send(res, 503, m.error)
      send(res, 200, JSON.stringify(m.city), MIME_TYPES['.json'])
    },
    /** 0 ms contextual social exchange & witness interception (#164). */
    async social(req, res) {
      if (down) return send(res, 503, 'the world has stopped')
      const now = Date.now()
      if (now - socialSince > 1000) { socialSince = now; socialed = 0 }
      if (++socialed > SOCIALS_A_SECOND) return send(res, 429, 'too many social requests: wait a second')
      const b = await body(req, 2048)
      if (b === null) return send(res, 413, 'too much')
      if (!b || typeof b !== 'object' || Array.isArray(b)) return send(res, 400, 'a social request is {by, actorId, action}')
      let by = 'player'
      if (b.by !== undefined) {
        if (typeof b.by !== 'string') return send(res, 400, 'say who you are: "by" is your name, up to 24 characters')
        by = text(b.by, 24)
        if (!by) return send(res, 400, 'say who you are: "by" is your name, up to 24 characters')
        if (by.includes('/')) return send(res, 400, 'a name with "/" in it is an actor of a rule: use another')
      }
      const actorId = typeof b.actorId === 'string' ? b.actorId.trim() : ''
      if (!actorId || !SOCIAL_ACTOR_ID.test(actorId) || FORBIDDEN_IDS.has(actorId)) return send(res, 400, 'actorId must be a valid actor id (1 to 64 characters)')
      const action = typeof b.action === 'string' ? b.action.trim().toLowerCase() : ''
      if (!SOCIAL_ACTIONS.has(action)) return send(res, 400, `action must be one of: ${[...SOCIAL_ACTIONS].join(', ')}`)
      const seed = Number.isFinite(b.seed) ? b.seed as number : 0
      const quiet = b.quiet === true
      const district = typeof b.district === 'string' ? text(b.district, 48) : ''
      const id = questions++
      const m = await new Promise<Answered<'social'>>((resolve) => { waiting.set(id, resolve); thread.postMessage({ social: { by, actorId, action, seed, quiet, ...(district ? { district } : {}) }, id }) })
      if (m.error) return send(res, m.status || 409, m.error)
      send(res, 200, JSON.stringify(m.social), MIME_TYPES['.json'])
    },
    /** Its anchor zones (#226): how they stand, one kept (a body) or one taken out (an id). */
    async anchors(req, res, taken) {
      if (down) return send(res, 503, 'the world has stopped')
      if (!anchorZones) return req.method === 'GET' ? send(res, 200, JSON.stringify({ enabled: false, anchors: [], ephemeralCells: 0, healedTotal: 0 }), MIME_TYPES['.json']) : send(res, 409, 'anchor zones are not on here')
      let op: AnchorsAsk = { op: 'stats' }
      if (req.method === 'DELETE') op = { op: 'remove', remove: taken }
      if (req.method === 'POST') {
        const b = await body(req, 2048)
        if (b === null) return send(res, 413, 'too much')
        const zone = zoneOf({ id: b?.id, name: text(b?.name, 60) || b?.id, owner: text(b?.by, 24), center: b?.center, radius: b?.radius })
        if (typeof zone === 'string') return send(res, 400, zone)
        op = { op: 'add', zone }
      }
      const id = questions++
      const m = await new Promise<Answered<'anchors'>>((resolve) => { waiting.set(id, resolve); thread.postMessage({ anchors: op, id }) })
      if (m.error) return send(res, m.status || 409, m.error)
      if (m.removed === false) return send(res, 404, 'no anchor zone of that id is in the world')
      send(res, m.added ? 201 : 200, JSON.stringify(m.stats ?? (m.added ? { anchor: m.added, promoted: m.promoted } : { removed: true })), MIME_TYPES['.json'])
    },
    /** How mending stands (#2447); asked with `ahead`, its clock and no other is moved on by so many ms first: what waits is mended the sooner. */
    async mends(req, res) {
      if (down) return send(res, 503, 'the world has stopped')
      if (!mends) return send(res, req.method === 'GET' ? 200 : 409, JSON.stringify({ minutes: 0 }), MIME_TYPES['.json'])
      const on = req.method === 'POST' ? (await body(req, 256))?.ahead as number : 0
      if (!Number.isFinite(on) || on < 0 || on > 86_400_000) return send(res, 400, 'ahead is how many ms, a day at most')
      const id = questions++, m = await new Promise<Answered<'mends'>>((resolve) => { waiting.set(id, resolve); thread.postMessage({ mends: { on }, id }) })
      if (m.error) return send(res, m.status || 503, m.error)
      if (on) shorter!.on(on)
      send(res, 200, JSON.stringify({ ...m.mends, file: { bytes: logBytes, ...shorter!.stats } }), MIME_TYPES['.json'])
    },
    /** What it stands on, and what of that its process holds now (tiles by level), with this server's memory. */
    async ground(res) {
      if (down) return send(res, 503, 'the world has stopped')
      const id = questions++
      const m = await new Promise<Answered<'grounds'>>((resolve) => { waiting.set(id, resolve); thread.postMessage({ grounds: true, id }) })
      if (m.error) return send(res, m.status || 503, m.error)
      send(res, 200, JSON.stringify({ ...groundWord(), core: announcedBuild.core, held: m.held, rss: process.memoryUsage().rss }), MIME_TYPES['.json'])
    },
    /** All that is kept, then what is done as it is done. `packed`: the page can read a frame that is deflated (`PACKED`). */
    stream(res, from, packed = false) {
      res.writeHead(200, { ...HEADERS, 'Content-Type': 'application/octet-stream', 'X-Accel-Buffering': 'no' })
      // What the world stands on, before anything else: a page whose own pin is another does not join (link.ts).
      res.write(frame(GROUND, 0, Buffer.from(JSON.stringify(groundWord()))))
      for (let i = Math.max(0, from); i < log.length; i++) { const small = packed && packs.get(log[i]); res.write(small ? frame(PACKED, i, small) : log[i]) }
      // A released world whose record says nowhere to arrive arrives where the server says (--arrive, sf/realm.json): said, not kept.
      // So is the sky (sky.ts). In one echo: a page takes no more than one that is not kept before "now".
      const beside = { ...(ground && !realm.arrive ? { arrive: groundWord().arrive } : {}), ...(sky ? { look: { sky: sky.record } } : {}) }
      if (Object.keys(beside).length) res.write(frame(ECHO, log.length, json({ by: 'the world', realm: beside })))
      res.write(frame(NOW, log.length, Buffer.from(Float64Array.of(Date.now()).buffer)))
      for (const [thing, body] of living) res.write(frame(LIVING, 0, Buffer.from(JSON.stringify({ thing, body }))))
      for (const wreck of wrecks.values()) res.write(frame(LIVING, 0, json({ wreck })))
      if (extractionFrame) res.write(extractionFrame)
      if (offered) res.write(offered)
      if (showing) res.write(showing)
      if (bodied) res.write(bodied)
      res.write(pluggedList())
      const reader = new Reader(res, (why: string) => { console.error(why); res.destroy() })
      announceCore(reader)
      for (const f of pluginStates.values()) reader.tell(PLUGGED, f)
      // What sleeps says nothing: the world says once more where everything is.
      thread.postMessage({ nudge: true })
      readers.add(reader)
      // (They have not heard where anyone is: all is said again, the same or not.)
      told.clear()
      res.on('close', () => readers.delete(reader))
    },
    async ask(req, res) {
      if (down) return send(res, 503, 'the world has stopped')
      const now = Date.now()
      if (now - since > 1000) { since = now; asked = 0 }
      if (++asked > ASKS_A_SECOND) return send(res, 429, 'too many asks')
      const parts: Buffer[] = []
      let size = 0
      // Said to be too much before any of it is read.
      if (Number(req.headers['content-length']) > 8 << 20) return send(res, 413, 'too much')
      for await (const chunk of req) { size += chunk.length; if (size > 8 << 20) return send(res, 413, 'too much'); parts.push(chunk) }
      // A big ask (a made thing's cells) counts as many: what all may send in a second is held to what it was when an ask was half a megabyte at most.
      asked += Math.floor(size / (512 << 10))
      if (asked > ASKS_A_SECOND) return send(res, 429, 'too many asks')
      if (logBytes + size > LOG_MOST) return send(res, 507, `this world keeps no more: what was done to it is ${LOG_MOST >> 20} MB`)
      let body: AskPosted
      try { body = JSON.parse(Buffer.concat(parts).toString('utf8')) } catch { return send(res, 400, 'not JSON') }
      const ask = allowed(body)
      if (typeof ask === 'string') return send(res, 400, ask)
      // In a released world an ask is answered once it is done, or 503 with why it was not (#526: its ground); in the town at once.
      const tell = (m: Asking) => { if (!ground) return thread.postMessage(m), send(res, 202, '{"asked":true}', MIME_TYPES['.json']); const id = questions++, timer = setTimeout(() => { waiting.delete(id); send(res, 202, '{"asked":true}', MIME_TYPES['.json']) }, WAIT_MOST); waiting.set(id, (a: Answer) => { clearTimeout(timer); if (a.error) send(res, 503, a.error); else send(res, 202, '{"asked":true}', MIME_TYPES['.json']) }); (m.then ?? m).id = id; thread.postMessage(m) }
      if (VALET_ID.test((ask.edit && ask.thing?.id) || ask.gone || '')) return send(res, 409, 'the valet brings that car and takes it away')
      // A stranger's, said so by the door (`stranger`, above): never kept or told.
      // (`at` is a stranger's word: `stranger` looks at what it is, each time it goes by it.)
      const as: Stranger | null = body.as && typeof body.as === 'object' ? { own: true, things: Number(body.as.things) || 0, cells: Number(body.as.cells) || 0, at: (body.as.at as number[] | null | undefined) ?? null, reach: Number(body.as.reach) || 0 } : null

      if (ask.director || ask.extraction || ask.minigame) {
        if (as && ask.extraction?.op !== 'event') return send(res, 403, 'starting or directing a world activity requires a host session')
        const id = questions++
        const result = await new Promise<Answered<'ask'>>(resolve => { waiting.set(id, resolve); thread.postMessage({ ask, id }) })
        if (result.error) return send(res, result.status ?? 409, result.error)
        return send(res, 200, '{"done":true}', MIME_TYPES['.json'])
      }
      // A thing made in place of another (`gone` with its cells): checked whole here, before anything is done, and then
      // the other is taken out and this one laid, one after the other with nothing between: both, or neither (#245).
      let replaced: (Ask & { gone: string }) | null = null
      if (ask.thing && ask.edit && ask.gone) {
        const t = things.get(ask.gone)
        if (!t) return send(res, 409, 'no thing of that id is in the world')
        if (going.has(ask.gone)) return send(res, 409, 'that thing is being made again in its place already')
        if (t.record.held) return send(res, 409, 'that thing is held: it is not made again in its place')
        if (living.has(ask.gone) || t.record.controls?.motor) return send(res, 409, 'that thing lives: it is not made again in its place')
        if (ask.gone === ask.thing.id) return send(res, 409, 'a thing is made in place of another, under an id of its own')
        replaced = { by: ask.by, gone: ask.gone, release: ask.release, ...emptying(t) }
        delete ask.gone
      }
      // A thing is made once: an id the world has is refused, so a send that is tried again cannot make two.
      // A stranger's (`as`): a thing of someone else's is theirs and an admin's to change, replace, take out or pick up; and one person has so many things, of so many cells, at most.
      if (as?.own) {
        const of = replaced?.gone ?? ask.gone ?? ask.hold ?? (ask.thing && !ask.edit ? ask.thing.id : undefined), t = of !== undefined && things.get(of)
        if (t && t.record.by !== ask.by) return send(res, 403, `that ${t.record.name || 'thing'} is someone else's: only whoever made it, or an admin, may ${ask.hold !== undefined ? 'pick it up' : replaced ? 'make it again' : ask.gone ? 'take it out' : ask.thing!.controls !== undefined ? 'bring it to life' : 'change it'}`)
      }
      if (as) { const why = stranger(ask, as, ask.thing && !ask.edit ? things.get(ask.thing.id)?.record : null); if (why) return send(res, 403, why) }
      if (as && ask.thing?.controls?.fine?.some((part) => !staged.has(part.kept) && !existsSync(join(fineDir, `${part.kept}.gz`)))) return send(res, 409, 'upload the fine cells before using them')
      // What others have built is not a visitor's to break; what lives (a car, whoever's) stands in no blast's way (blast-reach.ts, #2447).
      const standing = as && (ask.shots || ask.edit || ask.blast || ask.ignite || ask.ball) ? [...things.values()].map(({ record, box }) => ({ by: record.by, box, lives: living.has(record.id) || lives(record) })) : null
      // What a weapon fired: taken at once and done in turn, so that no trigger waits for the ground; and told to everyone, who draw it.
      if (ask.shots) {
        // (Whom they hit is judged at once, before the ground of any shot has come: where people were is soon forgotten.)
        if (ask.hits) { thread.postMessage({ hits: { by: ask.by, list: ask.hits } }); delete ask.hits }
        if (standing) Object.assign(ask, unharming(ask.shots, ask.by, [...standing, ...coming.values()]))
        if (ask.shots.length) thread.postMessage({ ask })
        if (ask.shots.length) relay(ask.by, ask.shots)
        return send(res, 202, '{"asked":true}', MIME_TYPES['.json'])
      }
      if (standing) {
        if (reachesBuilt(ask, ask.by, standing)) return send(res, 403, "that could damage someone else's thing")
        if (reachesBuilt(ask, ask.by, coming.values())) return send(res, 403, 'someone is building there')
      }
      if (as && ask.thing && ask.edit) {
        let n = 1, cells = cellsIn(ask.edit)
        for (const t of things.values()) if (t.record.by === ask.by && t.record.id !== replaced?.gone) { n++; cells += cellsOf(t) }
        for (const c of coming.values()) if (c.by === ask.by) { n++; cells += c.cells }
        if (n > as.things) return send(res, 403, `you have ${n - 1} things standing here, the most one person may: take one out first`)
        if (cells > as.cells) return send(res, 403, `that would be ${cells} cells of yours standing here, and the most one person may have is ${as.cells}: take something out first`)
      }
      if (ask.thing && ask.edit) { if (things.has(ask.thing.id) || coming.has(ask.thing.id)) return send(res, 409, 'a thing of that id is already in the world'); coming.set(ask.thing.id, { by: ask.by, box: ask.box, cells: cellsIn(ask.edit), lives: lives(ask.thing) }); if (replaced) going.add(replaced.gone) }
      else if ((ask.thing && !things.has(ask.thing.id)) || (ask.gone && !things.has(ask.gone))) return send(res, 409, 'no thing of that id is in the world')
      // (Said apart from a thing that is not there: whoever takes a thing out by its id falls back to its cells alone when it has no record, and must not while another ask has it.)
      else if (ask.gone && going.has(ask.gone)) return send(res, 409, 'that thing is on its way out already: ask again in a moment')
      // Taken out with its cells: they are the rows the world keeps for it, emptied; not while someone holds it or it lives (its cells are then not where they were put).
      if (ask.gone && ask.release) {
        const t = things.get(ask.gone)!
        if (t.record.held) return send(res, 409, 'that thing is held: it is not taken out with its cells')
        // A living thing's cells are a body now, wherever it has gone: the world's process takes the body out, and nothing of where it was made is emptied.
        if (living.has(ask.gone)) delete ask.release
        // A thing with a motor that the world's process has not yet said is alive (the world has only just woken): its
        // cells are a body in a moment, and emptying where it was made would leave the body alive with no record. In a
        // released world it may sleep instead (#526): the world's process takes its record out and empties nothing (world.ts `unplace`).
        else if (t.record.controls?.motor && !ground) return send(res, 409, 'that thing is waking: ask again in a moment')
      }
      if (ask.gone && ask.release) Object.assign(ask, emptying(things.get(ask.gone)!))
      if (ask.unrule && !rules.has(ask.unrule) && !(ask.unrule === TALK.id && talks)) return send(res, 409, 'no rule of that id is in the world')
      if (ask.rule && !rules.has(ask.rule.id) && !awaited.has(ask.rule.id)) { if (rules.size + awaited.size >= RULES_MOST) return send(res, 409, `a world has at most ${RULES_MOST} rules: take one out first`); awaited.add(ask.rule.id) }
      // A thing picked up: it must be there, in nobody's hand and not alive; the world's process is sent its cells.
      if (ask.hold !== undefined) {
        const t = things.get(ask.hold)
        if (!t) return send(res, 409, 'no thing of that id is in the world')
        if (going.has(ask.hold)) return send(res, 409, 'that thing is on its way out already: ask again in a moment')
        if (t.record.held) return send(res, 409, 'someone holds that already')
        if (t.record.controls?.motor) return send(res, 409, 'that thing is alive: it is not picked up')
        going.add(ask.hold)
        return tell({ ask: { ...ask, name: t.record.name, grain: t.record.grain }, rows: rowsOf(t) })
      }
      // Controls given to a thing that is there may bring it to life: the world's process is sent its cells with the ask.
      if (ask.thing && !ask.edit && ask.thing.controls !== undefined && things.get(ask.thing.id)!.record.grain) return send(res, 409, 'a thing of finer cells cannot be given controls yet')
      // `wait: true` with cells: answered once the world has laid them, with how many bodies they left loose (0: it all stands). Else at once.
      // A thing that comes with its controls is answered too, with whether it lives (`alive`); and a living thing taken out, once it is.
      if (Array.isArray(ask.thing?.controls?.fine)) {
        for (const part of ask.thing.controls.fine) {
          const stage = staged.get(part?.kept)
          if (stage) stage.until = Date.now() + STAGE_TTL
        }
      }
      if (ask.gone) going.add(ask.gone)
      // A blast, a fire or a ball waited for is answered once done, or with why it was not (#526: where its ground has not come).
      if (body.wait === true && (ask.blast || ask.ignite || ask.ball) && !replaced) {
        const id = questions++, timer = setTimeout(() => { waiting.delete(id); send(res, 202, '{"asked":true}', MIME_TYPES['.json']) }, WAIT_MOST)
        waiting.set(id, (m: Answered<'ask'>) => { clearTimeout(timer); if (m.error) return send(res, 503, m.error); send(res, 202, '{"asked":true,"done":true}', MIME_TYPES['.json']) })
        return thread.postMessage({ ask, id })
      }
      if (body.wait === true && (ask.edit || (ask.gone && !ask.release))) {
        const id = questions++, timer = setTimeout(() => { waiting.delete(id); send(res, 202, '{"asked":true}', MIME_TYPES['.json']) }, WAIT_MOST)
        waiting.set(id, (m: Answered<'ask'>) => { clearTimeout(timer); if (m.error) return send(res, 503, m.error); send(res, 202, JSON.stringify({ asked: true, laid: true, loose: m.loose, ...(m.alive !== undefined ? { alive: m.alive } : {}) }), MIME_TYPES['.json']) })
        // The two as one message: the world's process does both on their ground, or neither (world.ts `step`).
        return thread.postMessage(replaced ? { ask: replaced, then: { ask, id } } : { ask, id })
      }
      if (replaced) return tell({ ask: replaced, then: { ask } })
      tell(ask.thing && !ask.edit && ask.thing.controls !== undefined ? { ask, rows: rowsOf(things.get(ask.thing.id)!) } : { ask })
    },
    /** What someone asks of the valet (valet.ts): answered once it is done, or with why it was not, in words for them. */
    async valet(req, res) {
      if (down) return send(res, 503, 'the world has stopped')
      const from = await body(req, VALET_MOST)
      if (from === null) return send(res, 413, 'too much')
      if (logBytes + JSON.stringify(from ?? null).length > LOG_MOST) return send(res, 507, 'this world keeps no more')
      // (Taken for an ask of the valet: `valetAsk` checks every part of it.)
      const ask = valetAsk(from as ValetSent | undefined)
      if (typeof ask === 'string') return send(res, 400, ask)
      const id = questions++
      const { error, status, id: _, ...said } = await new Promise<Answered<'valet'>>((resolve) => { waiting.set(id, resolve); thread.postMessage({ valet: ask, id }) })
      if (error) return send(res, status || 503, error)
      send(res, 202, JSON.stringify(said), MIME_TYPES['.json'])
    },
    /** What a living thing's rider asks of it (#245): held by the core for a second, never kept. */
    async drive(req, res) {
      if (down) return send(res, 503, 'the world has stopped')
      const now = Date.now()
      if (now - drivenSince > 1000) { drivenSince = now; driven = 0 }
      if (++driven > DRIVES_A_SECOND) return send(res, 429, 'too many: say what a thing is to do four times a second, not more')
      const b = await body(req, 1024), axis = (v: unknown) => (Number.isFinite(v) ? Math.max(-1, Math.min(1, v as number)) : 0), unit = (v: unknown) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v as number)) : 0)
      if (!b || typeof b.id !== 'string' || !ID.test(b.id)) return send(res, 400, 'what a thing is told is {by, id, go, turn, rise, roll, jump}')
      if (!living.has(b.id)) return send(res, 409, 'no living thing of that id is in the world')
      ridden.add(b.id)
      // Getting on or off (`on`), said once; or what the thing is to do.
      if (typeof b.on === 'boolean') {
        if (typeof b.by !== 'string' || b.by.length > 64) return send(res, 400, 'who gets on or off is {by, id, on, seat}')
        // Which seat (#2447, rules/car-seats.ts): the driver's when none is said. The answer names the one that was taken, so a page knows this server has passenger seats.
        if (b.seat !== undefined && !SEATS.includes(b.seat as string)) return send(res, 400, `a seat is one of ${SEATS.join(', ')}`)
        const id = questions++
        const { error, status } = await new Promise<Answered<'drive'>>((resolve) => { waiting.set(id, resolve); thread.postMessage({ drive: { id: b.id as string, by: b.by as string, on: b.on as boolean, ...(b.on && b.seat ? { seat: b.seat as string } : {}) }, id }) })
        if (error) return send(res, status || 409, error)
        return send(res, 202, b.on ? JSON.stringify({ seat: b.seat ?? SEATS[0] }) : '{}', MIME_TYPES['.json'])
      }
      // What its radio plays, for whoever else is in it (#2447): said when it changes.
      if (b.radio !== undefined) {
        const radio = radioOf(b.radio)
        if (!radio || typeof b.by !== 'string' || b.by.length > 64) return send(res, 400, 'what a radio plays is {by, id, radio: {station, track, from}}')
        thread.postMessage({ drive: { id: b.id, by: b.by, radio } })
      }
      else thread.postMessage({ drive: { id: b.id, ...(typeof b.by === 'string' && b.by.length <= 64 ? { by: b.by } : {}), go: axis(b.go), turn: axis(b.turn), rise: axis(b.rise), roll: b.roll === true, jump: b.jump === true, ...(typeof b.boost === 'boolean' ? { boost: b.boost } : {}), ...(Number.isFinite(b.wetness) ? { wetness: unit(b.wetness) } : {}) } })
      send(res, 202, '{}', MIME_TYPES['.json'])
    },
  }
  console.log(`${of.id === HOME ? 'a shared world' : `the realm ${of.id}`} is kept in ${worldFile} (${log.length} things done to it so far)`)
  return world
}


  return { open }
}
