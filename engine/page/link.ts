// A page's line to a shared world (#140): in place of the worker that moves what is loose, the
// world process behind the page server (world.mjs), which does that for everyone in it. Asks go
// up as they would to the worker; what comes down is the world's stream, in the world's order:
// echoes of what anyone asked, at the moment it was done, and the core's words for what came of
// it. Nothing here is decided by the page.
import type { DamageOrigin, PlayerDamage } from './damage-events.ts'
import type { BodyTrack } from './body-track.ts'
import type { Answer, Ask } from './mover.ts'
import { readDirectorCommand, type DirectorCommand } from './connect.ts'
import { readMiniGameRule, type MiniGameRule } from './realms.ts'
import type { Thing } from './things.ts'
import { WORLD } from './bay.ts'
import { sane } from './door-clock.ts'
import { radioOf } from '../rules/car-seats.mjs'
import { leapt } from '../rules/honest-place.mjs'
import { BLOW, BODIES, ECHO, GROUND, HERE, LIVING, LOG, NOW, OFFERS, PACKED, PACKED_MOST, PLUGGED, SAID, SHOTS, SHOWN, STATE } from './frames.ts'
import { shotQueue, type Shot, type Shots } from './fired.ts'
import { shotsTold } from '../rules/shots.mjs'

/** An ask as the world did it: who asked, and what. An edit comes with the box of cells it can change, worked out by the server. */
/** What a rule gave someone's figure: a look (wear.ts), and a move by its name or its keys, the `n`th it was given, with what it is aimed at. */
export interface Limbs { look?: Look; move?: { n: number; name?: string; keys?: Move; aim?: [number, number, number] } }

export interface Echo { by: string; blast?: [number, number, number]; radius?: number; spark?: boolean; ignite?: [number, number, number]; edit?: number[]; box?: [number, number, number, number, number, number]; release?: [number, number, number]
  /** A made thing's record (things.ts): whole, with the edit that is its cells, or an id and the fields a lane changed. */
  thing?: Partial<Omit<Thing, 'cells' | 'box'>> & { id: string }
  /** The cells of a car the valet brought, as rows: they are a body's, and no edit of the world. */
  cells?: number[]
  /** A made thing that is no more, by its id. */
  gone?: string
  /** What the realm says of itself, or a change to that (#264): only what is given. */
  realm?: Partial<Realm> }
/** What a realm is (serve.mjs `recorded`): its name, what it is about in the words of whoever asked for it, where one arrives and how it looks. All of it is data someone sent. */
export interface Realm {
  name: string
  about: string
  /** Where one's feet are set down (the world's finest cells; without a height, on the ground there) and how one faces, radians. */
  arrive?: { at: [number, number] | [number, number, number]; yaw: number; pitch: number }
  /** What a page shows there: the hour (null: the sun where it always stood), rain 0 to 1, the last pass's colour and contrast in place of the hour's own, and what the finished picture is multiplied by. */
  look?: { hour?: number | null; rain?: number; grade?: [number, number]; tint?: [number, number, number]; /** The sky everyone in a server is under, whatever `hour` and `rain` say (world-sky.ts `readSky` reads it: it is a stranger's). */ sky?: unknown }
}
/** A realm's record after a change to it: only what a page reads of a realm (its name, about, arrival and look), whatever else a world's echo carries. */
const changed = (record: Realm, { name = record.name, about = record.about, arrive = record.arrive, look }: Partial<Realm>): Realm =>
  ({ ...record, name, about, arrive, look: look ? { ...record.look, ...look } : record.look })
/** What of a figure may be chosen (people.ts `figure`); whatever is left out comes of who they are. */
export type { Look } from './wear.ts'
import type { Look } from './wear.ts'
import type { Move } from './moves.ts'
import type { Act } from './act.ts'
/** A seat of a car by name, and how asking for one went. */
export type Seat = 'driver' | 'front' | 'rearLeft' | 'rearRight'
/** What a car's radio plays: a station, which of its tracks, and when that track began on the server's clock (ms). */
export interface CarRadio { station: string; track: number; from: number }
/** Someone else in a car: which seat, and at the wheel, what its radio plays. */
export interface Aboard { by: string; name: string; seat: Seat; radio?: CarRadio }
export type Rode = 'ok' | 'full' | 'far' | 'fast' | 'gone' | 'down' | 'unheard'
const isSeat = (s: unknown): s is Seat => s === 'driver' || s === 'front' || s === 'rearLeft' || s === 'rearRight'
/** What the world answers someone who asks about passive mode (rules/passive.mjs): how they stand, the seconds until it is over, and the seconds until it may be asked again. */
export interface PassiveAnswer { readonly passive: boolean; readonly ends?: number; readonly wait?: number }
/** The same as a server sent it: whatever is not of that shape is left out. */
export function passiveAnswer(v: unknown): PassiveAnswer | null {
  const o = v as { passive?: unknown; ends?: unknown; wait?: unknown } | null
  if (!o || typeof o.passive !== 'boolean') return null
  const seconds = (n: unknown) => (typeof n === 'number' && n > 0 && n <= 120 ? Math.ceil(n) : undefined)
  const ends = seconds(o.ends), wait = seconds(o.wait)
  return { passive: o.passive, ...(ends ? { ends } : {}), ...(wait ? { wait } : {}) }
}
/** Of someone who lies knocked out: that they can be helped up (rules/help.mjs), and if somebody is at it, who, and since when on the world's clock (ms). */
export interface Help { by?: string; since?: number }
/** The same as a server sent it: null where it says nothing of the kind. */
export function helpTold(v: unknown): Help | null {
  if (!v || typeof v !== 'object') return null
  const { by, since } = v as Record<string, unknown>
  return typeof by === 'string' && by.length > 0 && by.length <= 24 && typeof since === 'number' && Number.isFinite(since) ? { by, since } : {}
}
/** Someone in the world as the world tells of them: where their feet are, how they face, what they are doing. `seat` is a body the world moves for someone outside a page. */
export interface Someone { by: string; name: string; at: [number, number, number]; yaw: number; /** The body someone at a page wears, by the name of its file (player-look.ts): said once a second and when it changes, so none here is no word of it. Text a page sent: `isSkin` before anything is loaded by it. */ skin?: string; /** Passive (rules/passive.mjs): 1, players cannot hurt them nor they players; 2, the same, and about to end. None: not, or a server that knows nothing of it. */ passive?: number; /** Knocked out, and to be helped up. None: not, or a server that knows nothing of it. */ help?: Help; /** What their figure is doing: a weapon and its aim, counts of shots, swings and reloads, flags (figure-told.ts). None is standing or walking with empty hands. */ act?: Act; /** When they were there, on the server's clock (ms), and the number of that place, which only goes up: one no newer than the last says nothing new of where they are (rules/sampled.mjs, person-track.ts). A server from before this says neither. */ t?: number; n?: number; /** The living thing that carries them there, by its id. */ riding?: string; /** A seat taken while this page was silent. */ lostRide?: string; /** Which of its seats, when it is not the driver's (#2447, rules/car-seats.mjs). */ sits?: string; /** What the radio of the car they drive plays, while someone rides along. */ radio?: CarRadio; walking: number; down: boolean; flinch: boolean; seat: boolean; gone?: boolean; /** In the air: leaping, falling or flying. It does not walk. */ aloft?: boolean; /** The turn from their own upright to the world's (x, y, z, w), about the feet, when their down is not the world's. */ frame?: [number, number, number, number]; /** What a rule chose of how its actor looks (#264): colours as #rrggbb, build against the usual. The world's process has checked it. */ look?: Look; /** Which of the town's residents this body was until a rule took it (#218): the rule's own number for them, and the step they were in. Pages leave that resident out of the town's rule meanwhile. */ was?: number; stride?: number; /** What it is doing with its limbs (moves.ts): which setting of it this is, when it began on the world's clock (ms), a name or keys, and what it is aimed at. The world's process has checked it. */ move?: { n: number; since: number; name?: string; keys?: Move; aim?: [number, number, number] }; /** An actor that was asked to think and has not answered yet (#264). */ thinking?: boolean; /** Struck within the last second and a half (#366, rules/blows.mjs): when on the world's clock (ms) and which way it pushed them, a unit way in the world's axes. For whoever draws them to reel by. */ struck?: { t: number; way: [number, number, number]; force?: number } }
/** Something a rule offers people to do (rules/hands.mjs): a word to show, held or tapped, aimed or not, the key it would like, and who it is for (null: everyone). */
export interface Offer { rule: string; id: string; word: string; hold: boolean; aim: boolean; key: string; to: string[] | null }
/** Something a rule shows people (rules/hands.mjs): a line, meters (how full, 0 to 1), a score, picks to choose from, and who it is for (null: everyone). All of it is text a rule wrote: to be put as text. */
export interface Shown { rule: string; id: string; line: string; meters: { label: string; full: number; colour: string }[]; score: { label: string; value: string } | null; choice: { id: string; word: string }[] | null; to: string[] | null }
/** What the world says of the engine's plugins (serve.mjs, frame 11): the page sides there are, or something for one of them. */
export type Plugged = { list: { name: string; v: string }[] } | { plugin: string; state: unknown } | { plugin: string; once: unknown } | { plugin: string; gone: true } | { core: string; receipt?: string }
/** Something a world made ready has said: an ask as it was done, the core's words, or where someone there is. */
export interface Held { echo?: Echo; words?: Uint32Array<ArrayBuffer>; here?: Someone }
export const PILLAR = 15
type ExtractionAsk =
  | { op: 'start'; blocks: string[]; exitBlock: string; objectives: string[]; durationMs?: number; sandbox?: boolean }
  | { op: 'stop' }
  | { op: 'event'; collected?: string; extract?: boolean }
type PillarAsk = { director?: DirectorCommand; extraction?: ExtractionAsk; minigame?: { rules: MiniGameRule[] } }
type Bulletin = { eventId: string; district: string; origin: string; hops: number; headline: string; cue: string }
type ExtractionState = { phase: string; deadline: number | null; remaining: string[] }
type MiniUpdate = { owner: string; rules?: MiniGameRule[]; effects: import('../rules/run.mjs').MiniGameEffect[] }
type PillarMessage = { bulletin: Bulletin } | { extraction: ExtractionState } | { minigame: MiniUpdate } | { director: DirectorCommand }

/** Canonicalize the bounded command before it crosses the worker boundary. */
export function readPillarAsk(body: Record<string, unknown>): PillarAsk {
  const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
  const id = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 64
  const ids = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.length <= 64 && v.every(id)
  if ('director' in body) {
    const director = readDirectorCommand(body.director)
    if (director) return { director }
  } else if (object(body.minigame)) {
    const { rules } = body.minigame
    if (Array.isArray(rules) && rules.length <= 64) return { minigame: { rules: rules.map(readMiniGameRule) } }
  } else if (object(body.extraction)) {
    const { op, blocks, exitBlock, objectives, durationMs = 60000, sandbox = false, collected, extract = false } = body.extraction
    if (op === 'stop') return { extraction: { op } }
    if (op === 'event' && (collected === undefined || id(collected)) && typeof extract === 'boolean')
      return { extraction: { op, collected, extract } }
    if (op === 'start' && ids(blocks) && blocks.every(b => /^-?\d+,-?\d+$/.test(b)) && id(exitBlock) && blocks.includes(exitBlock) && ids(objectives) &&
        typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0 && durationMs <= 86400000 && typeof sandbox === 'boolean')
      return { extraction: { op, blocks, exitBlock, objectives, durationMs, sandbox } }
  }
  throw new Error('Invalid world activity command')
}
export interface Link {
  onbulletin?: (item: Bulletin) => void
  onextraction?: (state: ExtractionState) => void
  onminigame?: (update: MiniUpdate) => void
  ondirector?: (command: DirectorCommand) => void
  director(command: DirectorCommand): Promise<boolean>
  extraction(command: ExtractionAsk): Promise<boolean>
  minigame(rules: MiniGameRule[]): Promise<boolean>
  postMessage(ask: Ask & PillarAsk & { box?: readonly number[] }): void
  onmessage: ((e: { data: Answer }) => void) | null
  onerror: ((e: { message: string }) => void) | null
  /** An ask of anyone's, as the world does it. `live` is false for what was done before this page joined. */
  onecho: ((echo: Echo, live: boolean) => void) | null
  /** Which body a living thing is now (#245), by its thing's id; body 0 when it lives no more. Said as it changes and to each page as it joins. */
  onliving: ((living: { thing: string; body: number }) => void) | null
  /** A blow on this page's own person (#264, rules/blows.mjs): the speed it gives them (cells a second), or how long they are put on the ground (seconds). `up`: no blow, but somebody has helped them up (rules/help.mjs), with this much health. */
  onblow: ((blow: { by: string; push?: [number, number, number]; down?: number; up?: number; hit?: {
    damage: Exclude<PlayerDamage, { kind: 'police' }>
    from: DamageOrigin
  } }) => void) | null
  /** What someone else's weapon fired, just now (rules/shots.mjs): to be drawn and heard. Checked here again: it began as a stranger's words. */
  onshots: ((shots: { by: string; shots: Shot[] }) => void) | null
  /** This page's own weapons, told to the world a few times a second. A refusal is quiet: a trigger held down would say it over and over. */
  readonly shots: Shots
  /** What people's bodies can do, by whom (their name in the world), and how fast the world goes and who is spared that (#264, rules/bodies.mjs). Said as it changes and to each page as it joins. */
  onbodies: ((bodies: { clock: { rate: number; spare: string[] }; can: Record<string, Partial<Record<'pace' | 'jump' | 'climb' | 'fly' | 'fall', number>> & { down?: [number, number, number]; cling?: boolean }>; /** By person: the look and the move a rule gave their figure (people.ts, moves.ts). */ figure?: Record<string, Limbs>; /** By person: the living thing a rule has seated them on (its record's id). */ seat?: Record<string, string> }) => void) | null
  /** What the world's rules offer people to do, all of it, whenever it changes (and as it stands, when this is set). */
  onoffers: ((offers: Offer[]) => void) | null
  /** What the world's rules show people, all of it, whenever it changes (and as it stands, when this is set). */
  onshown: ((shown: Shown[]) => void) | null
  /** What of the engine's plugins this page is to have (plugins.ts): which page sides there are, and what each is given. Set, it is told what was said before. */
  onplugged: ((m: Plugged) => void) | null
  /** Picks from a choice a rule shows. */
  pick(rule: string, id: string, pick: string): void
  /** Does something a rule offers: which, whether it goes down or comes up, where the eyes are and which way they look. */
  act(rule: string, id: string, phase: 'down' | 'up', from: readonly [number, number, number], to: readonly [number, number, number]): void
  /** Says what a living thing is to do (go, turn and rise from -1 to 1), held by the world for a second. Resolves to the answer's HTTP status, 0 when the world was not reached: a server refuses what comes too fast (429). */
  drive(id: string, go: number, turn: number, rise: number, once?: 'roll' | 'jump', boost?: boolean, wetness?: number): Promise<number>
  /** This page's person has got on a living thing, or off it. Resolves to what the world said (#410): `ok`; `full`, no
   * seat is left on it (someone else rides it); `gone`, nothing of that id lives; `down`, the world has stopped; or
   * `unheard`, the world could not be reached (what was done stands until it says otherwise). */
  ride(id: string, on: boolean, seat?: Seat): Promise<Rode>
  /** Who else sits in a living thing, as they were last told of (#2447): the driver's seat is one that is not named. */
  aboard(id: string): Aboard[]
  /** A seat this page lost while it was silent. */
  onlostride?: (id: string) => void
  /** Whether the world has this page's own person passive, as it tells everyone: `Someone.passive`, 0 for not. */
  onpassive?: (is: number) => void
  /** Whether this page's own person can be helped up, and who is at it, as the world tells everyone: `Someone.help`. */
  onhelp?: (help: Help | null) => void
  /** The driver says what the car's radio plays, for whoever rides along. */
  radio(id: string, radio: CarRadio): void
  /** An ask in the world's own words (`GET /world/` says which): a thing with its cells, a change to a thing's fields. Resolves to whether it was taken. */
  ask(body: Record<string, unknown>): Promise<boolean>
  /** Asks the valet for a car (serve/valet.mjs `valetAsk`), or to mend or right the one this page's person drives. Null once it is done, else why not, in words for them. */
  valet(ask: Record<string, unknown>): Promise<string | null>
  /** Goes passive or leaves it, or says this page's person is back from the hospital (rules/passive.mjs). Null: the server did not answer, or is too old to know. */
  passive(what: 'on' | 'off' | 'back'): Promise<PassiveAnswer | null>
  /** Says where this page's eye is (the world's finest cells) and which way it faces, under a name others see, the emote its body is doing for as long as it does it, the body it wears, now and then, and what its figure is doing, if anything. */
  here(at: readonly [number, number, number], yaw: number, name?: string, frame?: readonly [number, number, number, number], emote?: { readonly n: number; readonly name: string; readonly over?: number }, skin?: string, act?: Act): void
  /** How often the world did not take the place this page said, for no one goes that fast (rules/honest-place.mjs), and where it has this page's person meanwhile (their eyes; null once it takes what is said again). */
  readonly refused: { times: number; at: readonly number[] | null }
  /** Where someone else in the world is, when the world says. */
  onhere: ((who: Someone) => void) | null
  /** Where a living thing is drawn, by its record's id, if it is drawn by the times told of it: whoever rides it is drawn on it (presence.ts). Set by whoever draws the things. */
  carrier: ((thing: string) => BodyTrack | undefined) | null
  /** Says something as this page's body (a name for it, then the words): everyone near hears. */
  say(name: string, text: string): void
  /** Something someone said, this page's own words among them. What it holds is text someone typed: to be shown, never obeyed. */
  onsaid: ((said: { n: number; by: string; name: string; text: string; at: [number, number, number] }) => void) | null
  /** Seconds on the world's own clock, which every page of it shares: the town's residents go by it. */
  clock(): number
  /** This page's name in the world: an echo `by` it is its own. */
  readonly me: string
  /** Where the world this line is to is kept: `/world` is home, `/realm/<id>/world` another realm. */
  readonly base: string
  /** Expires on disconnect or departure, even when the next stream has the same address. */
  readonly streamSignal: AbortSignal
  /** What the realm says of itself, as far as has been read. */
  readonly realm: Realm
  /** The realm's record: once when all that was kept has been read, and again whenever someone changes it. */
  onrealm: ((realm: Realm) => void) | null
  /**
   * Makes ready to be in another world (#264): opens its stream and holds what it says, this page still being in
   * the one it is in. Resolves when all that was kept there has been read, with what that realm is. Asked again for
   * another, the one made ready before is let go.
   */
  ready(base: string): Promise<Realm>
  /**
   * Leaves this world for the one made ready, at once: the old stream is hung up on, living things and people of
   * the old world are said to be gone (as the world would say it), `between` is called for the page to put away
   * what else it holds of the old world, and everything held of the other is said in order, as what was done before
   * this page joined. False if the expected destination has no live, complete stream.
   */
  go(between: () => void, expectedBase?: string): boolean
  /** Lets go of the world made ready: its stream is hung up on, so that a realm nobody is in can rest. */
  release(): void
  /** What the world made ready has said so far, in order: its asks as echoes and the core's words (for whoever shows that world before the page is in it). Empty when none is ready. */
  held(): Held[]
  /** Each thing the world made ready says after all that was kept, as it says it. */
  onheld: ((frame: Held) => void) | null
  /** Whether all that was kept before this page joined has been read. */
  readonly live: boolean
  /** A request to the world this line is to, as `fetch` makes one: through the door when the page joined through one (door.ts). */
  fetch(path: string, init?: RequestInit): Promise<Response>
}
/**
 * The way to a world that did not serve this page (#526, door.ts): its `fetch` in place of the browser's, who the
 * server says this page is, and the release this page draws, which the world must stand on.
 */
export interface Via { fetch(path: string, init?: RequestInit): Promise<Response>; readonly you: string; readonly pin: string | null; /** The world's time now, ms, or null while it is not known (door-clock.ts). */ time?(): number | null; /** The stream broke: the way is closed, and the page told why. */ lost(why: string): void }
/** The most one frame of a stream, or one reply through a door, may be (a made thing's cells are a few megabytes): a world is not trusted with a page's memory. */
export const FRAME_MOST = 64 << 20
/** How many seconds in a row may bring nothing while what was kept is still coming, before the stream is taken for broken. However long it takes in all, a line that keeps bringing some is waited for. */
const STALL = 30
/** Whether this browser can read a frame that comes deflated. */
const UNPACKS = typeof DecompressionStream === 'function'
/** The words of a frame that came deflated (frames.ts `PACKED`): as long as it said they are, and no longer than one may be. */
export async function unpacked(from: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const size = from.length < 4 ? Infinity : new DataView(from.buffer, from.byteOffset, 4).getUint32(0, true)
  if (size > PACKED_MOST) throw new Error('the world sent a frame too big for this page')
  const words = new Uint8Array(size), reader = new Blob([from.subarray(4)]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader()
  let length = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (length + value.length > size) { void reader.cancel(); throw new Error('the world sent a frame that is longer than it said') }
    words.set(value, length)
    length += value.length
  }
  if (length !== size) throw new Error('the world sent a frame that is shorter than it said')
  return words
}

/**
 * Who this page is to the world: made up once for this tab and kept while the tab lives, so a page loaded again is
 * the same person (what a rule gave them and what they hold are theirs still, #366). Another tab is someone else.
 * Where nothing can be kept (a private window) it is made up each time, as it always was.
 */
function mine(): string {
  const fresh = Math.random().toString(36).slice(2, 10)
  try { const kept = sessionStorage.getItem('village.me'); if (kept && /^[a-z0-9]{6,10}$/.test(kept)) return kept; sessionStorage.setItem('village.me', fresh) } catch { /* nothing can be kept here */ }
  return fresh
}

/** A line to the world kept at `base`: `/world` is home, `/realm/<id>/world` another realm of the same server (#264). */
export function link(base = '/world', via: Via | null = null): Link {
  // Through a door every request goes over its channels; a page the world's own server served asks it straight.
  const fetch = via ? via.fetch : globalThis.fetch.bind(globalThis)
  let live = false, numbered = 0
  /** Where this page last said its person is, and when. How often they have gone far at once: from the clock, so that a page loaded again says another number. */
  let said: { at: readonly number[]; t: number } | null = null, journeys = Date.now()
  let extractionState: ExtractionState | undefined
  let extractionListener: Link['onextraction']
  /** What is offered, as last said, and who hears it. */
  let offers: Offer[] = [], hears: ((offers: Offer[]) => void) | null = null
  let shown: Shown[] = [], sees: ((shown: Shown[]) => void) | null = null
  /** What was said of plugins, as last said: the list (under '') and each one's state. For whoever listens later, and to be taken back when this world is left. */
  const plugs = new Map<string, Plugged>()
  let plugged: ((m: Plugged) => void) | null = null
  let pendingCore: Plugged | undefined
  /** What this realm says of itself, and what of this world must be said to be gone when it is left: who is there, which things live. */
  let realm: Realm = { name: '', about: '' }
  const there = new Map<string, Someone>(), alive = new Set<string>()
  /** The stream being read, and one made ready beside it: what it has said so far, and whether all that was kept has come. */
  interface Line { core?: Plugged; base: string; stop: AbortController; held: { kind: number; data: unknown }[] | null; realm: Realm; whole: boolean }
  let line: Line, next: Line | null = null
  /** What the one made ready is, once all that was kept of it has been read. */
  let nextIs: Promise<Realm> | null = null
  // How far this machine's clock is behind the world's, ms, by the stamp on "now": as late as the history before it
  // took to come, so it is used only where the way to the world does not say the time (`Via.time`).
  let behind = 0
  const self: Link = {
    me: via ? via.you : mine(),
    fetch,
    get onextraction() { return extractionListener },
    set onextraction(listener) {
      extractionListener = listener
      if (extractionState) listener?.(extractionState)
    },
    carrier: null, onmessage: null, onerror: null, onecho: null, onhere: null, onsaid: null, onliving: null, onbodies: null, onblow: null, onshots: null, onrealm: null,
    shots: shotQueue((shots, hits) => fetch(`${base}/ask`, { method: 'POST', body: JSON.stringify({ by: self.me, ...(shots.length ? { shots } : {}), ...(hits.length ? { hits } : {}) }) }).then((r) => r.ok, () => false)),
    get base() { return base },
    get streamSignal() { return line.stop.signal },
    ready: () => Promise.reject(new Error('not yet')), go: () => false, held: () => [], onheld: null, release: () => {},
    get realm() { return realm },
    get onplugged() { return plugged },
    set onplugged(f: ((m: Plugged) => void) | null) {
      plugged = f
      if (!f) return
      for (const m of plugs.values()) f(m)
      if (pendingCore) { if (!line.stop.signal.aborted) f(pendingCore); pendingCore = undefined }
    },
    get onshown() { return sees },
    set onshown(f: ((shown: Shown[]) => void) | null) { sees = f; f?.(shown) },
    pick(rule, id, pick) { void fetch(`${base}/pick`, { method: 'POST', body: JSON.stringify({ by: self.me, rule, id, pick }) }).catch(() => {}) },
    get onoffers() { return hears },
    set onoffers(f: ((offers: Offer[]) => void) | null) { hears = f; f?.(offers) },
    act(rule, id, phase, from, to) { void fetch(`${base}/act`, { method: 'POST', body: JSON.stringify({ by: self.me, rule, id, phase, from, to }) }).catch(() => {}) },
    ride: (id, on, seat) => fetch(`${base}/drive`, { method: 'POST', body: JSON.stringify({ by: self.me, id, on, ...(on && seat && seat !== 'driver' ? { seat } : {}) }) }).then(async (r) => {
      if (r.ok) {
        // A server from before passenger seats puts everyone at the wheel, and does not say which seat it gave.
        if (!on || !seat || seat === 'driver' || (await r.json().catch(() => null))?.seat === seat) return 'ok' as const
        void self.ride(id, false)
        return 'full' as const
      }
      if (r.status === 503) return 'down' as const
      const why = await r.text().catch(() => '')
      return /too fast/.test(why) ? 'fast' as const : /too far/.test(why) ? 'far' as const : /seat/.test(why) ? 'full' as const : r.status === 409 ? 'gone' as const : 'unheard' as const
    }, () => 'unheard' as const),
    aboard: (id) => { const all: Aboard[] = []; for (const w of there.values()) if (w.riding === id) { const radio = radioOf(w.radio); all.push({ by: w.by, name: String(w.name ?? ''), seat: isSeat(w.sits) ? w.sits : 'driver', ...(radio ? { radio } : {}) }) } return all },
    radio(id, radio) { void fetch(`${base}/drive`, { method: 'POST', body: JSON.stringify({ by: self.me, id, radio }) }).catch(() => {}) },
    drive: (id, go, turn, rise, once, boost, wetness) => fetch(`${base}/drive`, { method: 'POST', body: JSON.stringify({ by: self.me, id, go, turn, rise, roll: once === 'roll', jump: once === 'jump', ...(boost !== undefined ? { boost } : {}), ...(wetness !== undefined ? { wetness } : {}) }) }).then((r) => r.status, () => 0),
    ask: (body) => fetch(`${base}/ask`, { method: 'POST', body: JSON.stringify({ by: self.me, ...body }) }).then(async (r) => { if (!r.ok) self.onerror?.({ message: `the world refused: ${await r.text()}` }); return r.ok }, () => false),
    valet: (ask) => fetch(`${base}/valet`, { method: 'POST', body: JSON.stringify({ by: self.me, ...ask }) }).then(async (r) => {
      if (r.ok) return null
      // (A server from before there was a valet answers 404. What a server says is shown to the player as text, and no more than a line of it.)
      return r.status === 404 ? 'This server has no valet yet.' : (r.status === 409 || r.status === 429) ? (await r.text().catch(() => '')).slice(0, 120) || 'Valet can’t come right now.' : 'Valet can’t come right now. Try again.'
    }, () => 'Valet can’t come right now. Try again.'),
    refused: { times: 0, at: null },
    here(at, yaw, name, frame, emote, skin, act) {
      // (Numbered by the clock, so that a page loaded again does not say a number it has said before.)
      // (And in ms that a clock set meanwhile does not bend: the world goes by how far apart two are, rules/sampled.mjs.)
      numbered = Math.max(Math.round(performance.timeOrigin + performance.now()), numbered + 1)
      // Set down elsewhere, by whatever it was (a trip by the map, a recovery, an arrival): that is said, or it would not be believed.
      const now = performance.now()
      if (said && leapt(said.at, at, (now - said.t) / 1000)) journeys++
      said = { at: [at[0], at[1], at[2]], t: now }
      const travel = journeys
      void fetch(`${base}/here`, { method: 'POST', body: JSON.stringify({ by: self.me, name, at, yaw, frame, emote, skin, act, seq: numbered, travel }) }).then(async (r) => {
        const has = r.ok ? await r.json() as { held?: boolean; at?: readonly number[] } : null
        if (!has) return
        self.refused.at = has.held && Array.isArray(has.at) ? has.at : null
        // Held after all (a line that stood still for long): they are there, so they went there, and the world hears it said as travel.
        if (has.held) { self.refused.times++; if (travel === journeys) journeys++ }
      }).catch(() => {})
    },
    passive: (what) => fetch(`${base}/passive`, { method: 'POST', body: JSON.stringify({ by: self.me, ...(what === 'back' ? { back: true } : { on: what === 'on' }) }) }).then(async (r) => (r.ok ? passiveAnswer(await r.json()) : null)).catch(() => null),
    // A page's body is its own to place, so the world has it as a page's; to speak it takes a seat's voice under the page's name.
    say(name, text) {
      // A page that has only just opened, or just stepped into a realm, may speak before that world has heard where
      // it is (a page says so ten times a second): the world answers 409, and the first words were lost without a
      // word (found by the hands lane, November 14). They are said again for a few seconds before anything is given up.
      // Said to the world they were said in: someone who has stepped on by then is not heard saying them in the next.
      const to = base
      const send = (tries: number): void => void fetch(`${to}/say`, { method: 'POST', body: JSON.stringify({ by: self.me, name, text }) }).then(async (r) => {
        if (r.status === 409 && tries > 0) { setTimeout(() => send(tries - 1), 300); return }
        if (!r.ok) self.onerror?.({ message: `not said: ${await r.text()}` })
      }, () => {})
      send(12)
    },
    clock: () => (via?.time?.() ?? Date.now() + behind) / 1000,
    get live() { return live },
    director: director => self.ask({ director }),
    extraction: extraction => self.ask({ extraction }),
    minigame: rules => self.ask({ minigame: { rules } }),
    postMessage(ask) {
      if (ask.director) { void self.director(ask.director); return }
      if (ask.extraction) { void self.extraction(ask.extraction); return }
      if (ask.minigame) { void self.minigame(ask.minigame.rules); return }
      // The world has its own clock: a page never asks it for time.
      if (!ask.blast && !ask.ignite && !ask.ball && !ask.edit) return
      const body = { by: self.me, blast: ask.blast, radius: ask.radius, spark: ask.spark, ignite: ask.ignite, ball: ask.ball, edit: ask.edit && Array.from(ask.edit), release: ask.release }
      void fetch(`${base}/ask`, { method: 'POST', body: JSON.stringify(body) }).then(async (r) => { if (!r.ok) self.onerror?.({ message: `the world refused: ${await r.text()}` }) }, (e) => self.onerror?.({ message: String(e) }))
    },
  }
  const text = new TextDecoder()
  /** A frame, read: JSON for what is JSON, the core's words for the rest. */
  const read = (kind: number, payload: Uint8Array<ArrayBuffer>): unknown => kind === NOW ? (payload.length >= 8 ? new Float64Array(payload.buffer, 0, 1)[0] : 0) : kind === LOG || kind === STATE ? new Uint32Array(payload.buffer, 0, payload.length / 4) : JSON.parse(text.decode(payload))
  /** A frame of the world this page is in, said to the page. */
  const say = (kind: number, data: unknown, n = 0) => {
    if (kind === NOW) { live = true; if (data && sane(data)) behind = data - Date.now(); self.onrealm?.(realm) }
    else if (kind === PILLAR) {
      const m = data as PillarMessage
      if ('bulletin' in m) self.onbulletin?.(m.bulletin)
      else if ('extraction' in m) { extractionState = m.extraction; self.onextraction?.(extractionState) }
      else if ('minigame' in m) self.onminigame?.(m.minigame)
      else { const command = readDirectorCommand(m.director); if (command) self.ondirector?.(command) }
    }
    else if (kind === SAID) self.onsaid?.(data as Parameters<NonNullable<Link['onsaid']>>[0])
    else if (kind === ECHO) {
      const echo = data as Echo
      if (echo.realm) { realm = changed(realm, echo.realm); if (live) self.onrealm?.(realm) }
      self.onecho?.(echo, live)
    }
    else if (kind === SHOWN) { shown = data as Shown[]; self.onshown?.(shown) }
    else if (kind === OFFERS) { offers = data as Offer[]; self.onoffers?.(offers) }
    else if (kind === BLOW) { const blow = data as Parameters<NonNullable<Link['onblow']>>[0]; if (blow.by === self.me) self.onblow?.(blow) }
    else if (kind === SHOTS) { const told = data as { by: string; shots: Shot[] }; if (live && told.by !== self.me && typeof shotsTold(told.shots) !== 'string') self.onshots?.(told) }
    else if (kind === BODIES) self.onbodies?.(data as Parameters<NonNullable<Link['onbodies']>>[0])
    else if (kind === PLUGGED) {
      const m = data as Plugged
      if ('list' in m) plugs.set('', m)
      else if ('state' in m) plugs.set(m.plugin, m)
      else if ('gone' in m) plugs.delete(m.plugin)
      else if (!live) return
      else if ('core' in m && !plugged) pendingCore = m
      plugged?.(m)
    }
    else if (kind === LIVING) { const l = data as { thing: string; body: number }; if (l.body) alive.add(l.thing); else alive.delete(l.thing); self.onliving?.(l) }
    else if (kind === HERE) {
      const who = data as Someone
      if (who.by === self.me) {
        if (typeof who.lostRide === 'string') self.onlostride?.(who.lostRide)
        self.onpassive?.(who.passive === 1 || who.passive === 2 ? who.passive : 0)
        self.onhelp?.(helpTold(who.help))
        return
      }
      if (who.gone) there.delete(who.by); else there.set(who.by, who)
      self.onhere?.(who)
    }
    else if (kind === LOG || kind === STATE) {
      const words = data as Uint32Array<ArrayBuffer>
      self.onmessage?.({ data: { words: words.slice(4), ms: 0, bodies: words[0], tried: 0, burning: words[1], flowing: words[2] !== 0, released: words[3] !== 0, ...(kind === STATE && n ? { stepAt: n } : {}) } })
    }
  }
  /** Reads a world's stream from its start: each frame is said to the page, or held while the page is in another world. `whole` is called when all that was kept has come. */
  const open = (at: string, whole?: (l: Line) => void): Line => {
    const l: Line = { base: at, stop: new AbortController(), held: whole ? [] : null, realm: { name: '', about: '' }, whole: false }
    // What has come of it, by the frames' own numbers (world-host.mjs `stream`, `keep`): what the world stands on first,
    // then all that was kept, from 0 with none missing, then one "now" with the count of it. A stream that is not that
    // is not whole, and a page is never left in half a world (#2387).
    let stands = false, now = false, count = 0, echoed = false, still = 0
    const amiss = (kind: number, n: number): string | null => {
      if (kind === GROUND) return stands ? 'the world said twice what it stands on' : null
      if (!stands) return 'the start of the world did not come'
      // Once joined, a number may go back (the world's file was compacted) but never skip.
      if (kind === LOG || kind === ECHO) return n === count || (now && n < count) ? null : `a part of what was done here is missing (${count} was due, and ${n} came)`
      if (kind === NOW) return now ? 'the world said twice that all had come' : n === count || (echoed && n === count - 1) ? null : `a part of what was done here is missing (${count} came of ${n})`
      return now ? null : 'the world went on before all that was done here had come'
    }
    const passed = (kind: number, n: number) => {
      if (kind === GROUND) stands = true
      else if (kind === LOG || kind === ECHO) count = n + 1
      // Where to arrive may be said as an echo that is not kept: it has the number the next kept one will have.
      else if (kind === NOW) { now = true; count = n }
      echoed = kind === ECHO
    }
    const broke = (e: unknown) => {
      if (l.stop.signal.aborted) return
      // A stream that cannot be read on is let go, so nothing more of it is held; through a door, the door closes and says why.
      l.stop.abort()
      // (Nothing more is heard of this world: whoever goes by it, or would do something in it, is to know.)
      if (l === line) live = false
      self.onerror?.({ message: String(e) })
      via?.lost(e instanceof Error ? e.message : String(e))
    }
    void (async () => {
      const response = await fetch(`${at}/stream?from=0${UNPACKS ? '&packed=1' : ''}`, { signal: l.stop.signal })
      if (!response.ok || !response.body) throw new Error(`no shared world here (${response.status})`)
      const reader = response.body.getReader()
      // (Seconds are counted, not a time compared: a page that was asleep or busy for a minute has seen one go by.)
      const watch = setInterval(() => {
        if (now || l.stop.signal.aborted) clearInterval(watch)
        else if (++still >= STALL) broke(new Error(`the world stopped coming: nothing for ${STALL} s, and not all of it is here`))
      }, 1000)
      // What has come and is not yet a whole frame. `room` grows by doubling, so a big frame that comes in many pieces
      // (up to 64 KB each through a door) costs about two copies in all, not one for every piece.
      let room = new Uint8Array(1 << 16), length = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) throw new Error('the world hung up')
        still = 0
        if (length + value.length > room.length) { const more = new Uint8Array(Math.max(room.length * 2, length + value.length)); more.set(room.subarray(0, length)); room = more }
        room.set(value, length)
        length += value.length
        const held = room.subarray(0, length)
        let from = 0
        for (;;) {
          if (held.length - from < 12) break
          const head = new DataView(held.buffer, held.byteOffset + from, 12), sent = head.getUint32(0, true), kind = sent === PACKED ? LOG : sent, n = head.getUint32(4, true), size = head.getUint32(8, true)
          if (size > FRAME_MOST) throw new Error('the world sent a frame too big for this page')
          const why = amiss(kind, n)
          if (why) throw new Error(why)
          if (held.length - from < 12 + size) break
          const came = held.slice(from + 12, from + 12 + size), data = read(kind, sent === PACKED ? await unpacked(came) : came)
          from += 12 + size
          if (l.stop.signal.aborted) return
          passed(kind, n)
          // What the world stands on comes first (#526): one that is not what this page was made for is not joined.
          if (kind === GROUND) {
            const is = (data as { release: string | null }).release ?? null, was = via ? via.pin : WORLD?.release ?? null
            if (is !== was) { l.stop.abort(); self.onerror?.({ message: `This world now stands on ${is ? `San Francisco release ${is.slice(0, 12)}` : 'the generated town'}, and this page was made for ${was ? `release ${was.slice(0, 12)}` : 'the town'}: load the page again to join it.` }); return }
            continue
          }
          // Through a door a page takes no plugin's page side and no core (#526): a host's code would run on this page's
          // origin, beside a visitor's key. What a plugin says to its page side is dropped with it.
          if (via && kind === PLUGGED) continue
          if (!l.held) { say(kind, data, n); continue }
          // Held for a page that is elsewhere: where things were a moment ago is of no use later, the rest is.
          if (kind === PILLAR) {
            if (!('extraction' in (data as PillarMessage))) continue
            const previous = l.held.findIndex(h => h.kind === PILLAR)
            if (previous >= 0) l.held.splice(previous, 1)
          }
          if (kind === PLUGGED) {
            const m = data as Plugged
            if ('once' in m) continue
            // A doorway may stay open across several builds. Install only
            // the last one, once the destination's history has been replayed.
            if ('core' in m) { l.core = m; continue }
          }
          if (kind === STATE || kind === HERE) { if (l.whole) { const last = l.held.findLastIndex((h) => h.kind === kind && (kind === STATE || (h.data as Someone).by === (data as Someone).by)); if (last >= 0) l.held.splice(last, 1) } else continue }
          if (kind === ECHO && (data as Echo).realm) l.realm = changed(l.realm, (data as Echo).realm!)
          l.held.push({ kind, data })
          if (kind === NOW) { l.whole = true; whole?.(l) }
          else if (l.whole && l === next && (kind === ECHO || kind === LOG || kind === HERE)) self.onheld?.(framed(kind, data))
        }
        // What is left of a frame goes to the front; the room stays, so the next pieces need no new one.
        if (from) { room.copyWithin(0, from, length); length -= from }
        if (room.length > 1 << 22 && length < 1 << 16) room = room.slice(0, 1 << 16)
      }
    })().catch(broke)
    return l
  }
  const framed = (kind: number, data: unknown): Held => (kind === ECHO ? { echo: data as Echo } : kind === HERE ? { here: data as Someone } : { words: (data as Uint32Array<ArrayBuffer>).slice(4) })
  self.held = () => (next?.stop.signal.aborted ? [] : next?.held ?? []).filter((h) => h.kind === ECHO || h.kind === LOG || h.kind === HERE).map((h) => framed(h.kind, h.data))
  line = open(base)
  self.ready = (at) => {
    // Asked again for the one already held, it is the one held: nothing it has said since is lost.
    if (next && !next.stop.signal.aborted && next.base === at && nextIs) {
      return next.whole ? Promise.resolve(next.realm) : nextIs
    }
    next?.stop.abort()
    return nextIs = new Promise((resolve, reject) => {
      const closed = () => reject(new Error('Destination stream closed before its history arrived'))
      next = open(at, l => {
        l.stop.signal.removeEventListener('abort', closed)
        resolve(l.realm)
      })
      next.stop.signal.addEventListener('abort', closed, { once: true })
    })
  }
  self.release = () => { next?.stop.abort(); next = null; nextIs = null }
  self.go = (between, expectedBase) => {
    const to = next
    if (!to?.whole || !to.held || to.stop.signal.aborted || (expectedBase !== undefined && to.base !== expectedBase)) return false
    next = null; nextIs = null
    line.stop.abort()
    // What lives and who is there, of the world left behind, are gone from this page: said as the world says it.
    for (const thing of alive) self.onliving?.({ thing, body: 0 })
    alive.clear()
    extractionState = undefined
    self.onextraction?.({ phase: 'stopped', remaining: [], deadline: null })
    between()
    for (const who of there.values()) self.onhere?.({ ...who, gone: true })
    there.clear()
    line = to; base = to.base; live = false; realm = { name: '', about: '' }
    // What the old world showed and offered is no longer shown or offered: the other says its own.
    shown = []; self.onshown?.(shown)
    offers = []; self.onoffers?.(offers)
    // What a rule of the old world gave people's bodies (what they can do, a look, a seat, the world's pace) is that
    // world's and ends at its door: bodies are as they are by themselves until the other world says otherwise, which
    // a world with nothing to say never does.
    self.onbodies?.({ clock: { rate: 1, spare: [] }, can: {}, figure: {}, seat: {} })
    for (const name of plugs.keys()) if (name) plugged?.({ plugin: name, gone: true })
    plugs.clear()
    pendingCore = undefined
    // All that was held, in order: what came before "now" is what was done before this page joined.
    const held = to.held
    to.held = null
    for (const h of held) say(h.kind, h.data)
    if (to.core) say(PLUGGED, to.core)
    return true
  }
  return self
}
