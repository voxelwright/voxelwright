// The world process (#140): one instance of the core, in a thread of its own behind the page
// server, that everyone in a shared world sees through. It is asked things (a blast, a fire, a
// thrown ball, an edit), does them one after another, moves on what is loose by its own clock,
// and says what happened in the core's own words. Nobody else decides anything: a page in a
// shared world applies only what this says, in the order it says it.
//
// To the server it posts, in order:
//   { echo }                      an ask, at the moment it is done: pages apply it then
//   { id, kind, ground }          the answer to a question (what is at a cell)
//   { id, at, kind, far }         the answer to a look (the first thing along a line)
//   { here }                      where someone in the world is now (people, below)
//   { said }                      something someone said
//   { log, state, counts }        what came of it or of a tick: `log` is what must never be
//                                 missed (cells out and back, bodies born and gone, dust),
//                                 `state` is where things are now (bodies, fire, water)
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
// @ts-expect-error Both names are declared below as what they are here; "conflicts with local declaration" is all this hides.
import { parentPort, workerData } from 'node:worker_threads'
import { gzipSync } from 'node:zlib'
import { controlsOf, numbers } from './page/living.ts'
import { tellMass, tellMotor } from './page/living/motor.ts'
import { blastReach } from './page/damage-events.ts'
import {
  accumulateGlassCrack,
  coarsePlaneFromSkinClip,
  detachedPanelsPartMask,
  freshDamageSnapshot,
  MAX_DURABLE_CUTS,
  MAX_DURABLE_PLANES,
  isBulletGlassEvent,
  keepImpact,
  nextBulletGlass,
  packPhysicalDamage,
  panelPartMask,
  round3,
  round4,
  unpackPhysicalDamage,
  VEHICLE_DENT_SPEED,
  worldHitToVehicleLocal,
  type BulletGlassEvent,
  type BulletGlassSnapshot,
  type DurableVehicleCut,
  type DurableVehicleImpact,
  type PhysicalVehicleDamage,
  type VehicleDamageSnapshot,
} from './page/vehicle-damage.ts'
import { PAGE_STAYS } from './rules/car-seats.ts'
import { things as livingThings } from './rules/things.ts'
import { IN_FLIGHT, shooting } from './rules/shooting.ts'
import { LASER_FAR, placeOf, ROUND, speedFor } from './rules/shots.ts'
import { valet, type ValetAsk } from './rules/valet.ts'
import { parked } from './page/living/parked.ts'
import { sight } from './rules/sight.ts'
import { mark, markHeard, placed, leftOver } from './rules/sampled.ts'
import { honestPlaces } from './rules/honest-place.ts'
import { hits as hitting } from './rules/hits.ts'
import { DOWN, OUT } from './page/act.ts'
import { rowsOf as keptRows } from './rules/kept.ts'
import { about, REACH_MOST } from './about.ts'
import { learnEmotes } from './page/emotes.ts'
import { learnClips, lengthOf, moveName, moveOf } from './page/moves.ts'
import { SF_PLAYER_SKIN, sfDonorSkins, sfPackedRoster } from './page/sf-resident-roster.ts'
import { residents, whereabouts, type Shock } from './page/residents.ts'
import { PASSING } from './page/told.ts'
import { createWalkGraph, squareBounds, type WalkSquareData } from './sf-walks.mjs'
import { lookOf, ownLook, type Look } from './page/wear.ts'
import { skyAt } from './page/world-sky.ts'
import { plugger } from './plugins.ts'
import { blows } from './rules/blows.ts'
import { harm as harms } from './rules/harm.ts'
import { bodies, CAN } from './rules/bodies.ts'
import { built } from './rules/built.ts'
import { hands } from './rules/hands.ts'
import { boxOf, holding, type HoldAsk, type PutAsk } from './rules/holding.ts'
import { thinking, type Asker, type Thinker, type ThinkWords, type ReadWords } from './mind/think.ts'
import { readDirectorCommand } from './page/connect.ts'
import { miniGameCommands, miniGameRun, rules as ruling } from './rules/run.ts'
import { createExtraction, createLivingCity, type DirectorSummary, type DistrictHeat, type ExtractionPhase, type ExtractionStep, type LivingCity, type StimulusAsk } from './rules/living-city.ts'
import { STIMULUS_KINDS, type StimulusKind } from './rules/stimulus.ts'
import { inferAffordances } from './make/affordances.ts'
import { directorCityBrief } from './make/director.ts'
import { text } from './text.ts'
import { reading } from './ground.ts'
import { mending } from './mends.ts'
import { puttingBack } from './put-back.ts'
import { AnchorZoneManager, ballRows, blocksOf, healable, rowsOf as cellRows, worldRows } from './anchor-zones.ts'
import { dropped, forget, ground as groundOf, preloadGround, hold, holding as tilesHeld, holds, levels, owned, owning, prepare, shares, unpin } from './page/bay.ts'
import type { Box, RealmKept, RuleKept, ThingAsked } from './serve/asks.ts'
import type { Row } from './serve/protocol.ts'
import type { AnchorsKept, FromWorld, groundHanded, ToWorld, WorldHostContext } from './serve/world-host.ts'
import type { Cell } from './anchor-zones.ts'
import type { Source } from './page/bay/manifest.ts'
import type { CoreExports } from './page/core-abi.d.ts'
import type { Someone } from './page/link.ts'
import type { Controls, FineKept, MassSpec, Motor } from './page/living/types.ts'
import type { MiniGameRule } from './page/realms.ts'
import type { SkinClip } from './page/told.ts'
import type { BlowsOptions } from './rules/blows.ts'
import type { SmartObject } from './rules/smart-objects.ts'
import type { Pane } from './rules/shots.ts'
import type { Resident } from './page/residents.ts'
import type { BuiltWorld } from './rules/built.ts'
import type { Doer } from './rules/harm.ts'
import type { DirectorCommand } from './page/connect.ts'
import type { Ground, Living, Moving, Person, Pose, Quat, RuleRef, Vec3, Want, Wrong } from './rules/records.ts'
import type { Running } from './rules/run.ts'
import type { ShootingOptions } from './rules/shooting.ts'
import type { Bring, ThingsOptions } from './rules/things.ts'


// ── What the server says to this process, and what it hears back ───────────
// (serve/world-host.ts has the names: what it sends is checked there, and arrives here as it was sent.)
/** Each of some records, with the keys of all the others as ones it has not: which it is can then be asked by any key. */
type Apart<Each, Keys extends PropertyKey = Each extends unknown ? keyof Each : never> = Each extends unknown ? Each & { [K in Exclude<Keys, keyof Each>]?: undefined } : never
/** What is said under a key, of all that the server says. */
type Of<Key extends PropertyKey> = Extract<ToWorld, { [K in Key]: unknown }>[Key & keyof Extract<ToWorld, { [K in Key]: unknown }>]
type WorldAsk = Of<'ask'>
/** What a rider says. Who gets on or off, and whose radio it is, is always named. */
type Driving = { id: string } & (
  | (Extract<Of<'drive'>, { on: boolean }> & { by: string })
  | (Extract<Of<'drive'>, { radio: unknown }> & { by: string })
  | Extract<Of<'drive'>, { go: number }>)
/** What a seat does or asks, each with what the server has seen that it says. */
type Seating = { by: string } & (
  | { op: 'join'; at?: Ground; yaw?: number } | { op: 'leave' | 'me' } | { op: 'walk'; to: Ground } | { op: 'turn'; yaw: number }
  | { op: 'say'; text: string } | { op: 'around'; since?: number; within?: number })
/** Everything the server says. Which it is, is asked by its key. */
type Heard = Apart<
  | Exclude<ToWorld, { drive: unknown } | { seat: unknown } | { talked: unknown } | { anchors: unknown } | { rule: RuleKept }>
  | { drive: Apart<Driving>; id?: number } | { seat: Seating; id: number } | { anchors: Apart<Of<'anchors'>>; id: number }
  | { talked: object | null }
  /** What a rule kept is read out of a file: any of it may be something else. */
  | { rule: RuleKept; kept?: { actors?: unknown; marks?: unknown; keep?: unknown } | null }>
/** An object of the release that was asked for, as it came. */
type Got = Of<'got'>
/** What is said to be done, or answered. */
type Said = Exclude<Heard, { got: Got }>
/** What this process says: something of its own (`FromWorld`), or the answer to a question, which stands under its number. */
type Answered = { id: number | undefined } & Record<string, unknown>
/** The thread's end of the line to the server. */
interface ServerLine {
  postMessage(m: FromWorld | Answered): void
  on(event: 'message', hear: (m: Heard) => void): unknown
  /** Says to this process what it might have been told by the server. */ emit(event: 'message', m: { ask: WorldAsk }): boolean
}
/** What a world's process is started with (serve/world-host.ts `open`). A host that stands alone gives a core and nothing more: its bytes, or where they lie. */
interface WorldGiven {
  core: string | Uint8Array<ArrayBuffer>
  ground?: ReturnType<typeof groundHanded>
  anchorZones?: AnchorsKept | null; mends?: { minutes: number; since: number } | null
  plugins?: string; fineDir?: string; valet?: WorldHostContext['valet']
}
// This file is only ever run as a thread, so its port is there, and `workerData` is what the host gave. Node's own types say
// `MessagePort | null` and `any`: these two say what the imported names are, once, and every message below is held to them.
declare const parentPort: ServerLine
declare const workerData: WorldGiven

// ── What this process keeps ────────────────────────────────────────────────
/** A column's rectangle on the ground: x0, z0, x1, z1. */
type Columns = [x0: number, z0: number, x1: number, z1: number]
/** Four numbers a car has, one a wheel or a corner; and six, one a panel or a side. */
type Four = [number, number, number, number]
type Six = [number, number, number, number, number, number]
/** A car's damage as it is worked on here: whole, and the lists in it are this process's own (`cloneDamage`). */
type Working = ReturnType<typeof cloneDamage>
/** A living thing with what only this process keeps of it. */
interface Alive extends Living {
  damage: Working | null; size: Vec3
  /** It has come to rest since its place was last written down, and when that was. */ rested?: boolean; wrote?: number
  /** Since when nobody has been near it. */ out?: number | undefined
}
/** Everyone with a body, with what is kept here of how they are told of. */
interface Body extends Person {
  /** `told` and `toldAt`: which move's keys pages were last sent, and when, ms. `over`: an emote has taken over from it. */ move?: Moving & { told?: number; toldAt?: number; over?: boolean }
  /** `on`: they are doing it still. */ emote?: Person['emote'] & { on?: boolean }
}
/** An actor, with what mind/think.ts keeps of one: only it and this file write `thinking`. */
type Actor = Body & Thinker
/** `Give` as this file fills it, with callbacks that know more of what they are handed than its own types say. */
type Knowing<Give, Own> = Omit<Give, keyof Own> & Own
/** What rules/shots.ts and rules/things.ts hand back of the living comes out of `alive`, and a place of theirs or of rules/blows.ts has three numbers. */
interface OwnShots {
  dent: (ref: string, a: Alive, hit: Parameters<ShootingOptions['dent']>[2]) => void
  pane: (ref: string, a: Alive, hit: Pane | 'repair') => boolean
  heard: (at: Vec3, radius: number) => void
}
interface OwnThings { retune: (a: Alive, motor: Motor) => void }
interface OwnBlows { blast: (at: Vec3, radius: number, spark: boolean) => void }
/** A resident a rule let go, on their way back to their round. */
type Returning = Body & { was: number; home: Vec3; back: number }
/** What about.ts gives: how bodies get about, and the places rules mark. */
interface Getting {
  /** The nearest place to (x, z) that nobody stands at and `can` allows, but for `but`. */ room(x: number, z: number, but: Person | null | undefined, can: (x: number, z: number) => boolean): number[]
  /** A body's next step: whether it moved. */ step(p: Person, now: number, tick: number, seconds: number): boolean
  mark: Does; nearness(): void; dropped(rule: string): void
  /** A rule's marks as they are to be kept, and put back as they were. */ kept(rule: string): Record<string, unknown> | undefined; back(rule: string, kept: unknown): void
}
/** How the ground's files are read (ground.ts `reading`), as bay.ts asks for them. */
type Reading = Required<Pick<Parameters<typeof hold>[0], 'read' | 'passed'>>
/** What a rule sent, of which these are numbers if they are finite: each is looked at so before it is used. */
type WithNumbers<Keys extends string> = Want & { [K in Keys]?: number }
/** A page that has gone: when, where they stood, how a rule had them look, and the place in a thing that is kept for them, or was and is lost. */
interface Away { t: number; at: Vec3; look: Person['look']; ridden: string | null; seat: string; lost?: string }
/** Something said aloud. */
interface Voice { n: number; by: string; name: string; text: string; at: number[]; t: number }
/** A resident near somebody, as a rule may be told of them. */
interface Neighbour { id: string; seed: number; home: Vec3; at: Vec3; yaw: number; stride: number; walking: boolean; far: number; archetype?: string; activity?: string; lod?: number }
/** A rule with what is counted of it here: what it was refused, and what it asked of the city, each since when. */
interface Counted extends Running { refusals?: { since: number; count: number }; stimSince?: number; stims?: number; socSince?: number; socs?: number }
/** What is done for a rule that asks for it by name. */
type Does = (rule: Counted, w: Want, now: number, wrong: Refuses) => unknown
/** Tells a rule what it got wrong. `still`: what it asked for before stands. */
type Refuses = (why: string, still?: boolean) => void
/** How cells came to change, as the anchor zones and the mending take it (`witness`). */
type How = 'loose' | 'kept' | 'replay' | 'before'
/** A swap of the core under way: what was said meanwhile, when it began, where the fire was, and how long the new core took to start. */
interface Swapping { held: Said[]; began: number; fire: Float32Array | null; ms?: number; error?: string }
/** A change that waits for its ground: see `pending`. */
interface Pending { said: Said; parts: Said[]; at: number[][]; whole: boolean; pins: object[]; why: string | null | undefined; over?: boolean; seat?: Arriving | null }
/** Who joins or walks, and the ground they will need. */
interface Arriving { by: string; box: number[] }
/** Life on San Francisco's streets, as its index lists it: a file of walks by its square's name. */
interface LifeIndex { life: Record<string, { path: string }> }
/** How a square's walks are read: at once from the disk, or asked for. */
type SquareLoader = (path: string) => { sync: () => WalkSquareData; async?: undefined } | { async: () => Promise<WalkSquareData | null>; sync?: undefined } | null

// ── The ground (#526) ──────────────────────────────────────────────────────
// A world is the generated town, or San Francisco from the release the server was started with (ground.ts): then
// this process holds that release's tiles, through page/bay.ts as every core of a page does, from the same pin, with
// the same landmarks and road's marks, round wherever it is asked about and wherever anything moves, before it does
// what was asked. It lets go of what nobody has been near for a while.
const GROUND = workerData.ground ?? null
/** Objects of an address's release asked of the server's thread, by number: what to do with each when it comes. */
const fetches = new Map<number, (value: Got) => void>()
let fetching = 0
/** What is said to this process before it is ready to do it (it is still reading its ground): done in order once it is (`hearing`, below). */
const early: Said[] = []
let hearing: ((said: Said) => void) | null = null
// One listener for everything, from the start: an object asked of the server is heard at once, before anything that
// waits its turn (what is waiting may be waiting for it); the rest is done in order.
parentPort.on('message', (m) => { if (m.got) { fetches.get(m.got.n)?.(m.got); fetches.delete(m.got.n) } else if (hearing) hearing(m); else early.push(m) })
/** Shared deterministic SF pedestrian walk graph and lazy life/*.json loader (#164). */
const sfWalks = createWalkGraph()
const sfSquares = new Map<string, string>()
let town: { at: number; list: Neighbour[]; by: Map<string, Neighbour> } = { at: 0, list: [], by: new Map() }
let sfIndex: LifeIndex | null = null
let sfSquareLoader: SquareLoader | null = null
async function initSfLife(source: Source, read: (url: string) => Promise<Response>, passed: (url: string, body: ArrayBuffer) => void) {
  const tryDiskIndex = (url: URL) => {
    try {
      const idx = JSON.parse(readFileSync(fileURLToPath(url), 'utf8'))
      if (!idx?.life) return null
      return {
        idx,
        loader: (relPath: string) => {
          const sqUrl = new URL(relPath, url)
          return { sync: () => JSON.parse(readFileSync(fileURLToPath(sqUrl), 'utf8')) }
        },
      }
    } catch { return null }
  }
  // 1. Prefer street life bundled in the pinned release manifest (local or remote).
  const rec = source?.record?.('life/index.json')
  if (rec) {
    try {
      const resp = await read(rec.url)
      if (resp.ok) {
        const buf = await resp.arrayBuffer()
        passed(rec.url, buf)
        const idx = JSON.parse(Buffer.from(buf).toString('utf8'))
        if (idx?.life) {
          sfIndex = idx
          sfSquareLoader = (relPath) => {
            const sqRec = source.record(`life/${relPath}`)
            if (!sqRec) return null
            if (sqRec.url.startsWith('file:')) {
              return { sync: () => JSON.parse(readFileSync(fileURLToPath(sqRec.url), 'utf8')) }
            }
            return {
              async: async () => {
                const r = await read(sqRec.url)
                if (!r.ok) return null
                const b = await r.arrayBuffer()
                passed(sqRec.url, b)
                return JSON.parse(Buffer.from(b).toString('utf8'))
              },
            }
          }
          return
        }
      }
    } catch { /* fall through to disk/pilot life */ }
  }
  // 2. Local release directory with life/ beside current.json, else built-in engine/sf/pilot-life/.
  const candidates: URL[] = []
  if (!GROUND!.remote && typeof GROUND!.pointer === 'string' && GROUND!.pointer.startsWith('file:')) {
    candidates.push(new URL('life/index.json', GROUND!.pointer))
  }
  candidates.push(new URL('./sf/pilot-life/index.json', import.meta.url))
  for (const url of candidates) {
    const found = tryDiskIndex(url)
    if (found) { sfIndex = found.idx; sfSquareLoader = found.loader; return }
  }
}
/** Loads SF life/*.json squares within `radius` cells of `(x, z)` lazily and caches them in `sfWalks`. */
function ensureSfSquares(x: number, z: number, radius = 3500) {
  if (!sfIndex?.life || !sfSquareLoader) return
  for (const [name, entry] of Object.entries(sfIndex.life)) {
    if (sfSquares.has(name)) continue
    const [x0, z0, x1, z1] = squareBounds(name)
    const dx = Math.max(x0 - x, 0, x - x1), dz = Math.max(z0 - z, 0, z - z1)
    if (Math.hypot(dx, dz) > radius) continue
    const loader = sfSquareLoader(entry.path)
    if (!loader) continue
    if (loader.sync) {
      sfSquares.set(name, 'held')
      try { sfWalks.addSquare(name, loader.sync()) } catch { sfSquares.delete(name) }
    } else if (loader.async) {
      sfSquares.set(name, 'asked')
      void loader.async().then((data) => {
        if (data) { sfWalks.addSquare(name, data); sfSquares.set(name, 'held'); town.at = 0 }
        else sfSquares.delete(name)
      }, () => sfSquares.delete(name))
    }
  }
}
/** Foot height on San Francisco ground (matches street.ts `feetAt`: avoids awning roofs). */
const sfFeetAt = (x: number, z: number) => { const ix = Math.round(x), iz = Math.round(z), f = core.feet_at(ix, iz), g = core.ground_at(ix, iz); return f - g > 25 ? g + 1 : f }
if (GROUND) {
  // What is not yet on disk is asked of the server's own thread, which asks the host once for everyone (ground.ts `once`).
  const fetcher = (url: string) => new Promise<Got>((resolve) => { const n = ++fetching; fetches.set(n, resolve); parentPort.postMessage({ wants: { n, url } }) })
  const { read, passed } = reading({ pointer: GROUND.pointer, bytes: Buffer.from(GROUND.bytes), cache: GROUND.cache, remote: GROUND.remote, fetcher }) as Reading
  // A tile taken after the solver was asked about its place (it kept air there) has the solver make its cells there
  // again (lib.rs `world_regrow`), past its edge as far as a sector reaches. Done again once everything asked for has
  // come (`fresh`), for what was asked meanwhile of a place whose tile was still on its way.
  const taken = (c: object, x0: number, z0: number, size: number) => { const b: Columns = [x0 - 96, z0 - 96, x0 + size + 96, z0 + size + 96]; (c as CoreExports).world_regrow(...b); grew.push(b) } // (bay.ts holds tiles for the cores given to it, and says of each only that it is an object.)
  const s = await hold({ pointer: GROUND.pointer, read, passed, heroes: JSON.parse(Buffer.from(GROUND.heroes).toString('utf8')), heroesFile: new Uint8Array(GROUND.heroes).slice().buffer, squares: GROUND.squares ? new Uint8Array(GROUND.squares).slice().buffer : null, kerbs: GROUND.kerbs ? new Uint8Array(GROUND.kerbs).slice().buffer : null, bridges: GROUND.bridges ? new Uint8Array(GROUND.bridges).slice().buffer : null, landmarks: GROUND.landmarks ? new Uint8Array(GROUND.landmarks).slice().buffer : null, tunnels: GROUND.tunnels ? new Uint8Array(GROUND.tunnels).slice().buffer : null, rules: GROUND.rules ? new Uint8Array(GROUND.rules).slice().buffer : null, taken, most: GROUND.most })
  if (s.release !== GROUND.release) throw new Error(`the world's process read release ${s.release}, the server ${GROUND.release}`)
  await initSfLife(s, read, passed)
  if (GROUND.arrive?.at) ensureSfSquares(GROUND.arrive.at[0], GROUND.arrive.at[GROUND.arrive.at.length - 1])
}
/** Where tiles have come since what was asked meanwhile was last made again (`fresh`): boxes of columns. */
let grew: Columns[] = []
/** After tiles were waited for: where any came, what was asked meanwhile while others were still on their way is made again. */
const fresh = () => { for (const b of grew.splice(0)) core.world_regrow(...b) }
/** Where one arrives in a released world, in cells: the realm's own word if it says one, else the server's (`--arrive`, sf/realm.json). */
const arrival = () => realmIs?.arrive?.at ?? GROUND?.arrive?.at ?? null
/** How long a tile nobody has been near is held, ms, and how often that is looked at. */
const UNHELD_AFTER = 20_000, UNHELD_EVERY = 5_000
/** What cannot be answered where the ground has not come: said, never answered as water. */
const UNHELD = 'the ground there has not come yet (the release\'s tile did not load): ask again in a moment'
/** What cannot be answered where holding the ground there would hold more of the city than this world may. */
const FULL = 'the world holds as much of the city as it may now: ask nearer to someone, or again in a while'
/** How long anything waits for its ground before it is refused, ms (serve.ts --ground-wait). */
const GROUND_WAIT = GROUND?.wait ?? 3000

// A server pins the same bytes it advertises to pages. Standalone hosts can still pass a path.
const startupBytes = typeof workerData.core === 'string' ? await readFile(workerData.core) : workerData.core
const { instance } = await WebAssembly.instantiate(startupBytes, {})
// The core may be swapped for a newer build while this process runs (`swap`, below): everything here asks `core` for
// what it needs at the moment it needs it, and keeps nothing of the core's memory from one call to the next.
let core = instance.exports as unknown as CoreExports // what core.wasm exports, from the generated core-abi.d.ts
// Cells may hold finer cells here (#259, #372): a made thing may be of cells of 2.5 or 1.25 cm.
core.fine_cells(1)
core.bodies_set_env?.(1, 0, 0)
if (GROUND) await prepare(core, { roadMarks: GROUND.marks as Uint8Array }) // (Or null where the release has none, which is as if none were given.)
/** While the core is being swapped: what was said meanwhile, to be done in order when the new one is whole; when it began; where the fire was. */
let swapping: Swapping | null = null
/** Where the core last said some of its fire was (three numbers a cell), or null when nothing burns: to light it again in another core. */
let fireSeen: Float32Array | null = null
// ── Anchor zones (#226) ──────────────────────────────────────────────────
// Where the server turns it on (serve.ts --anchor-regen-ttl), what is done outside every anchor zone is healed back
// once it has been left alone for a while (anchor-zones.ts has the rules). Without it all of this does nothing.
// The core says only what cells have become, so two more cores are kept: `mirror`, which is done everything the
// world's own is, each change after it has been asked what its cells were; and `bare`, to which nothing is done, which
// says whether what a cell is put back to is the ground's own.
const ZONES = workerData.anchorZones ?? null
const zones = !ZONES ? null : ZONES.kept ? AnchorZoneManager.deserialize(ZONES.kept, ZONES.policy) : new AnchorZoneManager(ZONES.policy)
/** The mark of a cell that holds finer cells (core kinds.rs `FINE`): never written. */
const FINE_MARK = 64
async function witnesses(bytes: Uint8Array) {
  const one = async () => { const c = (await WebAssembly.instantiate(bytes, {})).instance.exports as unknown as CoreExports /* the same file as the world's own */; c.fine_cells(1); return c }
  return { mirror: await one(), bare: await one() }
}
let seen = zones ? await witnesses(startupBytes) : null
/** Whether what the zones remember has changed since the server was last given it, and when that was. */
let zonesDirty = false, zonesKept = Date.now()
/** Does an edit in a core's own form (page/edits.ts), put last. `back`: it gives the world cells it was made with (`world_mend_rows`). */
function put(c: CoreExports, words: ArrayLike<number>, back = false) {
  // The room first, then the memory: making room may grow it, and what was read before is then gone.
  const room = c.edits_room(words.length)
  new Int32Array(c.memory.buffer, room, words.length).set(words)
  if (back) c.world_give_back(); else c.world_edit(-1)
}
/**
 * Tells the zones of an edit the world's core has done. `how`: 'loose', it may be healed back; 'kept', it stays as it
 * is (a made thing's cells, a rule's building: healing them would make two of a thing, or take it down); 'replay', it
 * is the world's history or a heal, and nothing is to be remembered. `asked`: it is an edit someone or a rule asked for,
 * laid or dug, and no damage: mending (#2447) leaves it. Answers the rows of the cells a loose one changed.
 */
function witness(words: ArrayLike<number>, how: How, asked = false): Row[] {
  if (how !== 'replay') mends?.heard(words, asked ? 'kept' : how)
  if (!zones) return []
  if (how === 'replay') { put(seen!.mirror, words); return [] }
  const now = Date.now(), changed: Row[] = []
  for (const block of blocksOf(words as number[])) { // (A list, or the core's own Int32Array: it is read by place and cut with `slice`, which both have.)
    const touched = block.ball ? ballRows(...block.ball) : worldRows(block.runs, block.per)
    // (Finer cells are not healed: put back as the world's own cells they would not be what they were.)
    if (how === 'kept' || block.per! > 1) { if (zones.forget(touched)) { zonesDirty = true; zonesKept = 0 } put(seen!.mirror, block.words); continue }
    const was: number[] = []
    for (const [x0, x1, y, z] of touched) for (let x = x0; x < x1; x++) was.push(seen!.mirror.world_kind(x, y, z))
    put(seen!.mirror, block.words)
    // A blast only takes away: what was air before it still is.
    const blast = block.ball?.[4] === 0, cells: Cell[] = [], base = new Map<string, number>()
    let k = 0
    for (const [x0, x1, y, z] of touched) for (let x = x0; x < x1; x++, k++) {
      if (blast && !was[k]) continue
      const kind = seen!.mirror.world_kind(x, y, z)
      if (kind === was[k]) continue
      cells.push({ x, y, z, kind })
      base.set(`${x},${y},${z}`, was[k])
    }
    if (!cells.length) continue
    const runs = cellRows(cells)
    zones.recordEdit(runs, (x, y, z) => base.get(`${x},${y},${z}`)!, now)
    for (const run of runs) changed.push(run)
    zonesDirty = true
  }
  return changed
}
/** Rows as one of the core's records of cells changed (bodies.rs): its tag, its length, the box round them, the rows. */
function rowsRecord(runs: readonly number[][]) {
  const box = boxRound(runs), out = new Uint32Array(8 + runs.length * 5)
  out.set([1, 6 + runs.length * 5, ...box])
  runs.forEach((r, i) => out.set(r, 8 + i * 5))
  return out
}
/** The box of cells round rows, high corner not included. */
function boxRound(runs: readonly number[][]): Box {
  const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
  for (const [x0, x1, y, z] of runs) [x0, y, z, x1, y + 1, z + 1].forEach((v, a) => { box[a] = a < 3 ? Math.min(box[a], v) : Math.max(box[a], v) })
  return box
}
/** When the bodies were last stepped, ms on this machine's clock: whatever the world moves is where it is as of then. */
let steppedAt = Date.now()
/** Seconds the solver was given and has not stepped yet, less than one step of it (rules/sampled.ts `leftOver`). */
let owed = 0
/** What mends the holes made here (#2447, below), or null. */
let mends: ReturnType<typeof mending> | null = null
/** The words of the last call, parted into what is log and what is state (`PASSING`: durable vehicle damage is snapshotted in controls.damage, #1151). `how` the cells it changed are to the anchor zones (`witness`); `also` are rows to be logged ahead of them. */
function told(n: number, released: boolean, how: How = 'loose', also: readonly number[][] = [], of: string | undefined = undefined) {
  const at = core.bodies_words()
  const words = new Uint32Array(core.memory.buffer, at, n)
  const log: Uint32Array<ArrayBuffer>[] = [], state: Uint32Array<ArrayBuffer>[] = [], bursts: [at: Vec3, radius: number][] = []
  for (let i = 0; i < words.length;) {
    const size = 2 + words[i + 1]
    ;(PASSING.has(words[i]) ? state : log).push(words.subarray(i, i + size))
    if (words[i] === 9) {
      const at = new Float32Array(words.buffer, words.byteOffset + (i + 2) * 4, 3)
      bursts.push([Array.from(at) as Vec3, words[i + 5]])
    }
    // Where some of the fire is (record 7: how many cells are alight, then three floats a cell): kept for a swap of the core.
    if (words[i] === 7) fireSeen = words[i + 2] ? new Float32Array(words.buffer.slice(words.byteOffset + (i + 3) * 4, words.byteOffset + (i + size) * 4)) : null
    i += size
  }
  const join = (parts: Uint32Array[]) => { const out = new Uint32Array(parts.reduce((sum, p) => sum + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length } return out }
  const counts = [core.bodies_count(), core.bodies_burning(), core.bodies_flowing(), released ? 1 : 0]
  if (!counts[1] && fireSeen) fireSeen = null
  if (zones) for (const r of log) if (r[0] === 1) { const rows = new Int32Array(r.length - 6); rows.set([1, (r.length - 8) / 5]); rows.set(new Int32Array(r.buffer, r.byteOffset + 32, r.length - 8), 2); witness(rows, how) }
  if (mends) for (const r of log) if (r[0] === 1 || r[0] === 15 || r[0] === 17) mends.record(r, how)
  if (also.length) log.unshift(rowsRecord(also))
  parentPort.postMessage({ log: join(log), state: join(state), counts, t: steppedAt, ...(of ? { of } : {}) })
  if (alive.size || wrecks.size) heed(words)
  blow.heed(words, Date.now())
  for (const [at, radius] of bursts) shock(at, radius, null, harm.whose(at))
}

// ── Living things (#245) ─────────────────────────────────────────────────
// A made thing whose record has `controls` with a motor lives: its cells are taken out of the world and it is a
// body the core keeps (bodies/living.rs). This process is the only one that moves it: a page says what its rider
// asks (`drive`), and sees where it is in the stream as it sees every body. Where each last slept is written into
// its record, so that a world started again (whose bodies are lost) stands it up there.
/** The id of a car the valet brought, or undefined: what is said of its coming and going alone is marked with it, and leaves the world's file with it (serve/world-host.ts `prune`). */
const valeted = (id: string) => (id.startsWith('valet-') ? id : undefined)
/** The living things, by their thing's id: the core's body, the controls, where it is, and whether it was awake when last told. */
const alive = new Map<string, Alive>()
/** Which bodies are left of each car that broke, by the body it was: its record is gone, and a page that joins is told by this what they were (#2590). */
const wrecks = new Map<number, Set<number>>()
/** True while `rise()` is replaying durable cuts so `heed()` updates `bornLow`/`bornCom` without re-appending cuts. */
let restoringDamage = false
/** Clones a durable damage snapshot into mutable server-side state. */
const cloneDamage = (d: VehicleDamageSnapshot) => ({
  rev: d.rev,
  impacts: d.impacts.map((m): DurableVehicleImpact => ({ at: [...m.at], speed: m.speed, push: m.push, ...(m.normal ? { normal: [...m.normal] } : {}) })),
  partMask: d.partMask >>> 0,
  wheel_health: [...d.wheel_health] as Four,
  charred: d.charred,
  glassCrack: [...d.glassCrack] as Four,
  ...(d.bulletGlass ? { bulletGlass: [...d.bulletGlass] as BulletGlassSnapshot } : {}),
  planes: d.planes.map((p) => [...p] as Four),
  wear: d.wear ?? 0,
  wrecked: d.wrecked === true,
  carved: d.carved === true,
  hurt: d.hurt === true,
  detached_wheels: d.detached_wheels ?? 0,
  carved_wheels: d.carved_wheels ?? 0,
  detached_panels: d.detached_panels ?? 0,
  panel_health: (d.panel_health ? [...d.panel_health] : [1, 1, 1, 1, 1, 1]) as Six,
  hull_crush: (d.hull_crush ? [...d.hull_crush] : [0, 0, 0, 0, 0, 0]) as Six,
  tire_pressure: (d.tire_pressure ? [...d.tire_pressure] : [1, 1, 1, 1]) as Four,
  tire_punctured: (d.tire_punctured ?? 0) & 0x0f,
  tire_shredded: (d.tire_shredded ?? 0) & 0x0f,
  cuts: d.cuts ? d.cuts.map((c): DurableVehicleCut => ({ kind: c.kind, params: [...c.params] })) : [],
})
/** Serializes mutable server-side damage state into an isolated immutable `VehicleDamageSnapshot` copy. */
const compactDamage = (d: Working): VehicleDamageSnapshot => ({
  rev: d.rev,
  impacts: d.impacts.map((m) => ({ at: [...m.at], speed: m.speed, push: m.push, ...(m.normal ? { normal: [...m.normal] } : {}) })),
  partMask: d.partMask >>> 0,
  wheel_health: [...d.wheel_health],
  charred: round4(d.charred),
  glassCrack: [...d.glassCrack],
  ...(d.bulletGlass ? { bulletGlass: [...d.bulletGlass] } : {}),
  planes: d.planes.map((p) => [...p]),
  ...(d.wear > 0 ? { wear: round4(d.wear) } : {}),
  ...(d.wrecked ? { wrecked: true } : {}),
  ...(d.carved ? { carved: true } : {}),
  ...(d.hurt ? { hurt: true } : {}),
  ...(d.detached_wheels ? { detached_wheels: d.detached_wheels } : {}),
  ...(d.carved_wheels ? { carved_wheels: d.carved_wheels } : {}),
  ...(d.detached_panels ? { detached_panels: d.detached_panels } : {}),
  ...(d.panel_health.some((v) => v < 1) ? { panel_health: [...d.panel_health] } : {}),
  ...(d.hull_crush.some((v) => v > 0) ? { hull_crush: [...d.hull_crush] } : {}),
  ...(d.tire_pressure.some((v) => v < 1) ? { tire_pressure: d.tire_pressure.map(round4) as Four } : {}),
  ...(d.tire_punctured ? { tire_punctured: d.tire_punctured & 0x0f } : {}),
  ...(d.tire_shredded ? { tire_shredded: d.tire_shredded & 0x0f } : {}),
  ...(d.cuts.length ? { cuts: d.cuts.map((c) => ({ kind: c.kind, params: [...c.params] })) } : {}),
})
const hasPhysicalDamage = (p: PhysicalVehicleDamage) =>
  p.wear > 0 || p.wrecked || p.carved || p.hurt || p.detached_wheels !== 0 || p.carved_wheels !== 0 || p.detached_panels !== 0
  || p.wheel_health.some((v) => v < 1) || p.panel_health.some((v) => v < 1) || p.hull_crush.some((v) => v > 0)
  || (p.tire_punctured ?? 0) !== 0 || (p.tire_shredded ?? 0) !== 0 || (p.tire_pressure?.some((v) => v < 0.999) ?? false)
const physicalBitsOf = (p: Working) => {
  const hasTireDamage = (p.tire_punctured ?? 0) !== 0 || (p.tire_shredded ?? 0) !== 0 || (p.tire_pressure?.some((v) => v < 0.999) ?? false)
  const needsRepair = ((p.detached_wheels & ~p.carved_wheels) !== 0 || p.detached_panels !== 0 || p.hull_crush.some((v) => v > 0) || hasTireDamage) ? 1 : 0
  const wearBucket = Math.round(Math.max(0, Math.min(1, p.wear ?? 0)) * 15) & 15
  return needsRepair | (p.wrecked ? 2 : 0) | (((p.detached_wheels ?? 0) & 15) << 2) | (wearBucket << 6)
}
/** Reads a rolling vehicle's authoritative physical damage from `core.wasm`. */
function readCoreDamage(body: number) {
  if (!body || typeof core.living_damage_get !== 'function' || typeof core.living_damage_ptr !== 'function') return null
  const n = core.living_damage_get(body)
  if (!n) return null
  return unpackPhysicalDamage(new Uint32Array(core.memory.buffer, core.living_damage_ptr(), n))
}
/** Restores a rolling vehicle's physical damage snapshot into `core.wasm`. */
function writeCoreDamage(body: number, d: Partial<PhysicalVehicleDamage> & Pick<VehicleDamageSnapshot, "wheel_health">) {
  if (!body || !d || typeof core.living_damage_set !== 'function') return false
  const packed = packPhysicalDamage(d)
  const room = core.edits_room(packed.length)
  new Uint32Array(core.memory.buffer, room, packed.length).set(packed)
  return core.living_damage_set(body, packed.length) === 1
}
/** Minimum interval between incremental damage snapshot commits per vehicle (ms); structural changes commit immediately. */
const DAMAGE_COMMIT_GAP_MS = 1000
/** Canonical signature of a vehicle's durable damage excluding `rev`, so identical states never append redundant ECHO records. */
const damageSignature = (d: Working) => JSON.stringify({ ...compactDamage(d), rev: 0 })
/** Replays durable structural cuts (`SKIN_CLIP` cutKind 1/2/3) into `core.wasm` without spawning duplicate debris. */
function replayCoreCuts(body: number, cuts: readonly DurableVehicleCut[]) {
  if (!body || !cuts?.length || typeof core.living_restore_cut !== 'function') return
  restoringDamage = true
  try {
    for (const c of cuts) {
      const room = core.edits_room(8)
      new Float32Array(core.memory.buffer, room, 8).set(c.params)
      const n = core.living_restore_cut(body, c.kind)
      if (n > 0) {
        const words = new Uint32Array(core.memory.buffer, core.bodies_words(), n)
        const brokeBody = words[0] === 6
        told(n, false, 'kept')
        if (brokeBody) break
      }
    }
  } finally {
    restoringDamage = false
  }
}
/** Ensures `a.damage` exists as mutable server-side damage state. */
const ensureDamage = (a: Alive) => (a.damage ??= cloneDamage(a.controls.damage ?? freshDamageSnapshot(0)))
/** Syncs authoritative physical damage from `core.wasm` into `a.damage` and checks whether anything changed. */
function syncPhysicalIntoDamage(a: Alive) {
  if (!a.body || a.controls.scheme !== 'drive') return false
  const phys = readCoreDamage(a.body)
  if (!phys) return false
  if (!a.damage && !hasPhysicalDamage(phys)) return false
  const d = ensureDamage(a)
  let changed = false
  const set = <K extends 'wear' | 'wrecked' | 'carved' | 'hurt' | 'detached_wheels' | 'carved_wheels' | 'detached_panels' | 'tire_punctured' | 'tire_shredded'>(k: K, v: Working[K]) => { if (d[k] !== v) { d[k] = v; changed = true } }
  const setArr = <K extends 'wheel_health' | 'panel_health' | 'hull_crush' | 'tire_pressure'>(k: K, arr: Readonly<Working[K]>) => { if (d[k].length !== arr.length || arr.some((v, i) => d[k][i] !== v)) { d[k] = [...arr] as number[] as Working[K]; changed = true } }
  set('wear', phys.wear)
  set('wrecked', phys.wrecked)
  set('carved', phys.carved)
  set('hurt', phys.hurt)
  set('detached_wheels', phys.detached_wheels)
  set('carved_wheels', phys.carved_wheels)
  set('detached_panels', phys.detached_panels)
  setArr('wheel_health', phys.wheel_health)
  setArr('panel_health', phys.panel_health)
  setArr('hull_crush', phys.hull_crush)
  setArr('tire_pressure', phys.tire_pressure)
  set('tire_punctured', phys.tire_punctured)
  set('tire_shredded', phys.tire_shredded)
  const masked = (d.partMask & ~detachedPanelsPartMask(phys.detached_panels)) >>> 0
  if (masked !== d.partMask) { d.partMask = masked; changed = true }
  // Wrecked vehicles carry durable charring so late/restored clients show identical scorched state.
  if (phys.wrecked && d.charred < 0.94) { d.charred = 0.94; changed = true }
  a.lastPhysBits = physicalBitsOf(d)
  return changed
}
/** Mends a car whole, as the driver's own key does alone: its look, its panels and how it drives. */
function mend(id: string, a: Alive) {
  if (!core.living_repair(a.body)) return false
  const { damage: _, ...controls } = a.controls
  Object.assign(a, { controls, damage: null, lastDamageSig: null, damagePending: false, lastPhysBits: 0 })
  parentPort.postMessage({ echo: { by: 'the world', thing: { id, controls }, mended: true } })
  return true
}
/** Applies `motor` to living body `a` and re-restores authoritative physical damage clamped to the motor's wheel layout (#1151). */
function applyMotorWithDamage(a: Alive, motor: Motor, scheme: Controls['scheme'] = a.controls.scheme) {
  if (!a.body || !motorOf(a.body, numbers(motor))) return { ok: false, trimmed: false }
  let trimmed = false
  if (scheme === 'drive' && a.damage) {
    const wheelCount = Math.min(4, motor.feet.length)
    const wheelMask = wheelCount >= 4 ? 0xf : ((1 << wheelCount) - 1)
    const prevDet = a.damage.detached_wheels ?? 0
    const prevCarved = a.damage.carved_wheels ?? 0
    const prevPunc = a.damage.tire_punctured ?? 0
    const prevShred = a.damage.tire_shredded ?? 0
    a.damage.detached_wheels &= wheelMask
    a.damage.carved_wheels &= wheelMask
    a.damage.tire_punctured = prevPunc & wheelMask
    a.damage.tire_shredded = prevShred & wheelMask
    trimmed = a.damage.detached_wheels !== prevDet
      || a.damage.carved_wheels !== prevCarved
      || a.damage.tire_punctured !== prevPunc
      || a.damage.tire_shredded !== prevShred
    for (let w = wheelCount; w < 4; w++) {
      if (a.damage.wheel_health[w] !== 1) { a.damage.wheel_health[w] = 1; trimmed = true }
      if (a.damage.tire_pressure[w] !== 1) { a.damage.tire_pressure[w] = 1; trimmed = true }
    }
    writeCoreDamage(a.body, a.damage)
    a.lastPhysBits = physicalBitsOf(a.damage)
  }
  return { ok: true, trimmed }
}
/** Persists `a.damage` as a new durable revision in `controls.damage` via durable `ECHO` if its state actually changed. */
function commitDamage(id: string, a: Alive, now = Date.now()) {
  if (!a.damage) return false
  const sig = damageSignature(a.damage)
  if (sig === a.lastDamageSig) {
    a.damagePending = false
    return false
  }
  a.damage.rev++
  a.lastDamageSig = sig
  a.lastDamageCommit = now
  a.damagePending = false
  a.controls = { ...a.controls, damage: compactDamage(a.damage) }
  parentPort.postMessage({ echo: { by: 'the world', thing: { id, controls: a.controls } } })
  return true
}
/** A thing's cells (rows of x0, x1, y, z, kind) as a body's: the box round them, a kind for each cell. Only cells the world still has are taken: a blast since it was made may have had some. */
function grid(rows: number[], there: boolean) {
  const lo: Vec3 = [Infinity, Infinity, Infinity], hi: Vec3 = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i + 4 < rows.length; i += 5) { lo[0] = Math.min(lo[0], rows[i]); hi[0] = Math.max(hi[0], rows[i + 1]); lo[1] = Math.min(lo[1], rows[i + 2]); hi[1] = Math.max(hi[1], rows[i + 2] + 1); lo[2] = Math.min(lo[2], rows[i + 3]); hi[2] = Math.max(hi[2], rows[i + 3] + 1) }
  const size = hi.map((h, a) => h - lo[a]) as Vec3
  // The core's own limit (bodies/living/mod.rs `spawn`).
  if (!size.every((s) => s >= 1 && s <= 160) || size[0] * size[1] * size[2] > 96 ** 3) return null
  const cells = new Int32Array(size[0] * size[1] * size[2])
  let any = false
  for (let i = 0; i + 4 < rows.length; i += 5) for (let x = rows[i]; x < rows[i + 1]; x++) {
    if (there && core.world_kind(x, rows[i + 2], rows[i + 3]) !== rows[i + 4]) continue
    cells[x - lo[0] + size[0] * (rows[i + 3] - lo[2] + size[2] * (rows[i + 2] - lo[1]))] = rows[i + 4]
    any = true
  }
  return any ? { cells, size, low: lo } : null
}
/** Brings a thing to life, or gives one that lives a new motor. `fresh` is false for a world started again: its cells were taken when it first lived. */
function live(id: string, value: Controls | undefined, rows: number[] | undefined, fresh: boolean, name = '', beforePost?: () => void) {
  const controls = controlsOf(value)
  if (!controls) return
  const cleanControls = fresh && controls.damage !== undefined ? (() => { const c = { ...controls }; delete c.damage; return c })() : controls
  const known = alive.get(id)
  if (known) {
    if (known.body) syncPhysicalIntoDamage(known)
    const prev = known.controls, was = prev.motor?.mass
    // Asked by its own words, not by the weight `controlsOf` gives a model that names none: a car given its own weight
    // keeps it through controls that say nothing of it. The body keeps it too, and is told it again when it next rises.
    const asked = value?.motor?.mass === undefined && was ? was : cleanControls.motor.mass
    const weighing = (mass: MassSpec | undefined): Motor => { const { mass: _, ...motor } = cleanControls.motor; return mass ? { ...motor, mass } : motor }
    known.controls = {
      ...cleanControls,
      motor: weighing(asked),
      ...(prev.rest !== undefined && cleanControls.rest === undefined ? { rest: prev.rest } : {}),
      ...(prev.driven && !cleanControls.driven ? { driven: true } : {}),
      ...(prev.damage !== undefined && cleanControls.damage === undefined ? { damage: prev.damage } : {}),
    }
    if (name) known.name = name
    if (known.body) {
      const { ok, trimmed } = applyMotorWithDamage(known, cleanControls.motor, cleanControls.scheme)
      // The core may not take it (a cut car is not weighed again): what is written is what it weighs.
      if (ok && asked && JSON.stringify(was ?? null) !== JSON.stringify(asked) && !massOf(known.body, asked)) known.controls = { ...known.controls, motor: weighing(was) }
      if (ok && trimmed && known.damage) {
        known.damage.rev++
        known.lastDamageSig = damageSignature(known.damage)
        known.damagePending = false
        known.controls = { ...known.controls, damage: compactDamage(known.damage) }
      }
    }
    return known.controls
  }
  const g = rows && grid(rows, fresh)
  if (!g) return
  // `born`: where it is until the core says it has moved (its middle where it was made, or where it last slept), for
  // `livesNow` only. It is not its pose: a pose is written into its record as where it sleeps.
  const born: Pose = !fresh && cleanControls.rest ? { at: cleanControls.rest.at, rot: cleanControls.rest.rot } : { at: g.low.map((v, a) => v + g.size[a] / 2) as Vec3, rot: [0, 0, 0, 1] }
  // `rows`: its cells as it was made, to stand it up again after it has slept (#526). `body` 0: asleep, no body in the core.
  const restoredDamage = !fresh && cleanControls.damage ? cloneDamage(cleanControls.damage) : null
  const a: Alive = {
    body: 0, controls: cleanControls, name, pose: null, born, size: g.size, awake: true, rows,
    origLow: [g.low[0], g.low[1], g.low[2]],
    bornLow: [g.low[0], g.low[1], g.low[2]],
    bornCom: [g.size[0] / 2, g.size[1] / 2, g.size[2] / 2],
    damage: restoredDamage,
    lastDamageSig: restoredDamage ? damageSignature(restoredDamage) : null,
    lastDamageCommit: -Infinity,
    damagePending: false,
    lastPhysBits: restoredDamage ? physicalBitsOf(restoredDamage) : 0,
  }
  alive.set(id, a)
  // In a released world a thing stood up again where nobody's ground is held sleeps until someone comes near (`sleeper`).
  if (GROUND && !fresh && !nearSomeone(born.at)) return
  if (!rise(id, a, fresh, g, beforePost)) alive.delete(id)
}
/** Gives a body its motor. False where the core will not take it (a number past what it reads). */
const motorOf = (body: number, motor: Float32Array<ArrayBuffer>) => tellMotor(core, body, motor)
/** Applies an optional intact mass / ballast spec to a living vehicle (#1497). Must be called after consuming `living_spawn` output words. */
const massOf = (body: number, mass: MassSpec | undefined) => tellMass(core, body, mass)
/** Has the core make a living thing's body, from its cells (`g`, or its rows as it was made), where it last slept. False where it could not. */
function rise(id: string, a: Alive, fresh: boolean, g = grid(a.rows, false), beforePost?: () => void) {
  if (!g) return false
  // The room first, then the memory: making room may grow it.
  const room = core.edits_room(g.cells.length)
  new Int32Array(core.memory.buffer, room, g.cells.length).set(g.cells)
  const n = core.living_spawn(g.size[0], g.size[1], g.size[2], g.low[0], g.low[1], g.low[2], fresh ? 1 : 0), body = core.living_last()
  if (!body) return false
  // A motor the core will not take (a number past what it reads) is no living thing: the body is taken out again, and nothing is said to be alive with a motor it does not have.
  if (!motorOf(body, numbers(a.controls.motor))) { beforePost?.(); told(n, false, 'kept'); told(core.living_vanish(body), false, 'kept'); return false }
  a.body = body; a.awake = true
  a.origLow = [g.low[0], g.low[1], g.low[2]]
  a.bornLow = [g.low[0], g.low[1], g.low[2]]
  a.bornCom = [g.size[0] / 2, g.size[1] / 2, g.size[2] / 2]
  if (typeof driven !== 'undefined') driven.tune(id)
  beforePost?.()
  told(n, false, 'kept', [], valeted(id))
  // Apply intact vehicle ballast mass/COM/moments after `told(n)` consumes `living_spawn`'s words,
  // and before replaying any durable cuts so cuts shift the ballasted COM identically to solo (#1497).
  massOf(body, a.controls.motor.mass)
  // Restore durable structural cuts and physical vehicle damage before placing at rest pose (#1151).
  if (!fresh && a.controls.damage) {
    a.damage = cloneDamage(a.controls.damage)
    a.lastDamageSig = damageSignature(a.damage)
    a.damagePending = false
    if (a.damage.cuts.length) replayCoreCuts(body, a.damage.cuts)
    writeCoreDamage(body, a.damage)
    if (typeof core.bodies_flush === 'function') {
      restoringDamage = true
      try {
        const dn = core.bodies_flush()
        if (dn > 0) told(dn, false, 'kept')
      } finally {
        restoringDamage = false
      }
    }
    a.lastPhysBits = physicalBitsOf(a.damage)
  }
  if (!fresh && a.controls.rest) core.living_place(body, ...a.controls.rest.at, ...a.controls.rest.rot)
  parentPort.postMessage({ living: { thing: id, body } })
  nudged = true
  return true
}
/**
 * Writes where a sleeper sleeps into its record, if it has moved since that was last written and it is twenty seconds
 * since: every such change is kept in the world's file, and a frog that hops and stops all day must not fill it.
 */
function rests(now: number) {
  for (const [id, a] of alive) {
    if (a.damagePending && a.damage && now - (a.lastDamageCommit ?? -Infinity) >= DAMAGE_COMMIT_GAP_MS) {
      if (a.body) syncPhysicalIntoDamage(a)
      commitDamage(id, a, now)
    }
    if (!a.rested || a.awake || !a.pose || now - (a.wrote ?? -Infinity) < 20_000) continue
    a.rested = false
    const was = a.controls.rest, at = a.pose.at.map((v) => Math.round(v * 100) / 100) as Vec3, rot = a.pose.rot.map((v) => Math.round(v * 10000) / 10000) as Quat
    if (was && Math.hypot(at[0] - was.at[0], at[1] - was.at[1], at[2] - was.at[2]) < 0.05 && Math.abs(rot[0] * was.rot[0] + rot[1] * was.rot[1] + rot[2] * was.rot[2] + rot[3] * was.rot[3]) > 0.9999) continue
    a.wrote = now
    a.controls = { ...a.controls, rest: { at, rot } }
    parentPort.postMessage({ echo: { by: 'the world', thing: { id, controls: a.controls } } })
  }
}
/**
 * Writes into a living thing's record that it has been got on or driven (`controls.driven`), the first time it is,
 * by a rider or a rule: in the world's file, so it holds after the world starts again (make.ts `asPut` goes by it).
 */
function rode(a: Living | undefined) {
  if (!a || a.controls.driven) return
  const id = [...alive].find(([, x]) => x === a)?.[0]
  if (!id) return
  a.controls = { ...a.controls, driven: true }
  parentPort.postMessage({ echo: { by: 'the world', thing: { id, controls: a.controls } } })
}
/** What the core said, for the living: where each is, which broke (it lives no more, and its record goes), which fell asleep (where is written in its record), and durable vehicle damage snapshots (#1151). */
function heed(words: Uint32Array<ArrayBuffer>) {
  const f = new Float32Array(words.buffer, words.byteOffset, words.length)
  const i32 = new Int32Array(words.buffer, words.byteOffset, words.length)
  const awake = new Set<number>(), broke = new Set<number>(), damageDirty = new Set<string>(), clipDirty = new Set<string>()
  /** Hardest STRUCK impact per living driving vehicle in this tick (matches `living.ts`). */
  let hardestStruck: Map<string, { at: Vec3; speed: number; push: number }> | null = null
  let moved = false
  /** What was cut off each body in this answer, and what of the wrecks is no more. */
  let cutOff: Map<number, number[]> | null = null
  const over = wrecks.size ? new Set<number>() : null
  const bodies = new Map([...alive].map(([id, a]): [number, string] => [a.body, id]))
  for (let i = 0; i < words.length;) {
    const tag = words[i], n = words[i + 1], at = i + 2
    if (tag === 2 && n >= 11) {
      const id = bodies.get(words[at]), a = id ? alive.get(id) : undefined
      if (a) {
        a.bornCom = [f[at + 5], f[at + 6], f[at + 7]]
        a.bornLow = [i32[at + 8], i32[at + 9], i32[at + 10]]
      }
    } else if (tag === 5) {
      moved = true
      for (let k = at; k < at + n; k += 8) {
        const a = alive.get(bodies.get(words[k])!) // (No name for that body: nothing is kept under none.)
        if (a) a.pose = { at: [f[k + 1], f[k + 2], f[k + 3]], rot: [f[k + 4], f[k + 5], f[k + 6], f[k + 7]] }
      }
    } else if (tag === 10 && n >= 10 && !restoringDamage) {
      const sa = words[at], sb = words[at + 1], speed = f[at + 5], push = f[at + 6], flags = words[at + 9]
      if ((flags & 24) === 0 && speed >= VEHICLE_DENT_SPEED && Number.isFinite(speed) && Number.isFinite(push) && push >= 0) {
        const hitAt: Vec3 = [f[at + 2], f[at + 3], f[at + 4]]
        if (bodies.has(sa) && bodies.has(sb)) harm.met(bodies.get(sa)!, bodies.get(sb)!)
        for (const bid of [sa, sb]) {
          if (!bid) continue
          const id = bodies.get(bid), a = id ? alive.get(id) : undefined
          if (!a || a.controls.scheme !== 'drive') continue
          const other = bid === sa ? sb : sa
          if (other && !bodies.has(other) && !harm.marks(id!, hitAt)) continue
          hardestStruck ??= new Map()
          const prev = hardestStruck.get(id!) // (Where there is a thing there is its id, here and below.)
          if (!prev || speed > prev.speed) hardestStruck.set(id!, { at: hitAt, speed, push })
        }
      }
    } else if (tag === 11) {
      for (let k = at; k < at + n; k += 12) {
        awake.add(words[k])
        const id = bodies.get(words[k]), a = id ? alive.get(id) : undefined
        if (a) {
          a.speed = f[k + 1]
          if (!restoringDamage && a.controls.scheme === 'drive') {
            const flags = words[k + 7]
            const physBits = ((flags & 8) ? 1 : 0) | ((flags & 32) ? 2 : 0) | (((flags >>> 24) & 15) << 2) | (((flags >>> 28) & 15) << 6)
            if (physBits !== (a.lastPhysBits ?? 0)) {
              a.lastPhysBits = physBits
              damageDirty.add(id!)
            }
          }
        }
      }
    } else if (tag === 16 && n >= 17 && !restoringDamage) {
      const childId = words[at], parentId = words[at + 1], cutKind = words[at + 8]
      // (Cut: not a panel that came off in a crash, nor a wreck's hulk.)
      if (cutKind < 4 && bodies.has(parentId)) harm.harmed(bodies.get(parentId)!)
      if (childId !== parentId) {
        if (wrecks.has(parentId)) wrecks.get(parentId)!.add(childId)
        else if (bodies.has(parentId)) { cutOff ??= new Map(); cutOff.set(parentId, [...(cutOff.get(parentId) ?? []), childId]) }
      }
      if (childId === parentId) {
        const id = bodies.get(childId), a = id ? alive.get(id) : undefined
        if (a && a.controls.scheme === 'drive') {
          if (cutKind === 5 && f[at + 10] >= 0.5) {
            const pMask = panelPartMask(Math.round(f[at + 9]))
            if (pMask) {
              const d = ensureDamage(a)
              d.partMask = (d.partMask & ~pMask) >>> 0
              clipDirty.add(id!)
              damageDirty.add(id!)
            }
          } else if (cutKind === 1 || cutKind === 2 || cutKind === 3) {
            const d = ensureDamage(a)
            const params: SkinClip['params'] = [
              round4(f[at + 9]), round4(f[at + 10]), round4(f[at + 11]), round4(f[at + 12]),
              round4(f[at + 13]), round4(f[at + 14]), round4(f[at + 15]), round4(f[at + 16]),
            ]
            if (d.cuts.length < MAX_DURABLE_CUTS) d.cuts.push({ kind: cutKind, params })
            if (cutKind === 2 && d.planes.length < MAX_DURABLE_PLANES) {
              const plane = coarsePlaneFromSkinClip({
                cutKind,
                off: [i32[at + 2], i32[at + 3], i32[at + 4]],
                size: [words[at + 5], words[at + 6], words[at + 7]],
                params,
                mask: words.subarray(at + 17, at + n),
              })
              if (plane) d.planes.push(plane)
            }
            clipDirty.add(id!)
            damageDirty.add(id!)
          }
        }
      }
    } else if (tag === 3) over?.add(words[at])
    else if (tag === 6) { over?.add(words[at]); broke.add(words[at]); if (bodies.has(words[at])) harm.harmed(bodies.get(words[at])!) }
    i = at + n
  }
  for (const [id, a] of [...alive]) {
    if (broke.has(a.body)) {
      const crashAt = a.pose?.at ?? a.born?.at ?? null
      alive.delete(id)
      const left = cutOff?.get(a.body), c = a.controls
      if (left && c.scheme === 'drive' && c.husk) {
        wrecks.set(a.body, new Set(left))
        const { scheme, motor, husk } = c
        parentPort.postMessage({ wreck: { body: a.body, low: a.origLow, size: a.size, panels: a.damage?.detached_panels ?? 0, wheels: a.damage?.detached_wheels ?? 0, controls: { scheme, motor, husk } } })
      }
      driven.broke(id)
      if (crashAt) emitWorldStimulus('crash', crashAt, { radius: 550, meta: { thing: id, name: a.name || id } })
      removeMadeThingFromCity(id)
      parentPort.postMessage({ living: { thing: id, body: 0 } })
      parentPort.postMessage({ echo: { by: 'the world', gone: id } })
    } else if (moved) {
      // Asleep now: where is to be written, if it is somewhere else than was last written.
      if (a.awake && !awake.has(a.body) && a.pose) a.rested = true
      a.awake = awake.has(a.body)
    }
  }
  if (over?.size) for (const [body, left] of wrecks) {
    for (const id of over) left.delete(id)
    if (!left.size) { wrecks.delete(body); parentPort.postMessage({ wreck: { body, over: true } }) }
  }
  const impactChanged = new Set<string>()
  if (hardestStruck) {
    for (const [id, hit] of hardestStruck) {
      const a = alive.get(id)
      if (!a || !a.body) continue
      const d = ensureDamage(a)
      const local = worldHitToVehicleLocal(hit.at, a.pose ?? a.born, a.bornLow ?? a.origLow, a.origLow, a.bornCom)
      let changed = keepImpact(d.impacts, { at: local, speed: round3(hit.speed), push: round3(hit.push) })
      const g0 = d.glassCrack[0], g1 = d.glassCrack[1], g2 = d.glassCrack[2], g3 = d.glassCrack[3]
      // Normalize glass height & zone in the exterior's rest frame so server glassCrack matches `crash-field.ts` (#1151).
      const rb = a.controls.hero?.restBox
      const f0 = a.controls.fine?.[0]
      const extLow: Readonly<Vec3> = rb ? rb.low : f0 ? f0.low : [0, 0, 0]
      const extSize: Vec3 = rb
        ? [rb.size[0] / rb.per, rb.size[1] / rb.per, rb.size[2] / rb.per]
        : f0 ? [f0.size[0] / f0.per, f0.size[1] / f0.per, f0.size[2] / f0.per]
        : a.size
      const extLocal: Vec3 = [local[0] - extLow[0], local[1] - extLow[1], local[2] - extLow[2]]
      accumulateGlassCrack(d.glassCrack, extLocal, extSize, a.controls.motor.front, hit.speed, hit.push)
      if (d.glassCrack[0] !== g0 || d.glassCrack[1] !== g1 || d.glassCrack[2] !== g2 || d.glassCrack[3] !== g3) changed = true
      if (changed) {
        impactChanged.add(id)
        damageDirty.add(id)
      }
    }
  }
  if (damageDirty.size) {
    const now = Date.now()
    for (const id of damageDirty) {
      const a = alive.get(id)
      if (!a || !a.body) continue
      const prevPanels = a.damage?.detached_panels ?? 0
      const prevWheels = a.damage?.detached_wheels ?? 0
      const prevPunctured = a.damage?.tire_punctured ?? 0
      const prevShredded = a.damage?.tire_shredded ?? 0
      const prevWrecked = a.damage?.wrecked ?? false
      const physChanged = syncPhysicalIntoDamage(a)
      if (a.damage && (physChanged || impactChanged.has(id) || clipDirty.has(id))) {
        const structural = clipDirty.has(id)
          || a.damage.rev === 0
          || a.damage.detached_panels !== prevPanels
          || a.damage.detached_wheels !== prevWheels
          || a.damage.tire_punctured !== prevPunctured
          || a.damage.tire_shredded !== prevShredded
          || a.damage.wrecked !== prevWrecked
        if (structural || now - (a.lastDamageCommit ?? -Infinity) >= DAMAGE_COMMIT_GAP_MS) {
          commitDamage(id, a, now)
        } else {
          a.damagePending = true
        }
      }
    }
  }
}

/** Edits in the core's own form (page/edits.ts), put last. `how` they are to the anchor zones, and the answer: `witness`. */
function edit(words: ArrayLike<number>, how: How = 'kept') {
  put(core, words)
  return witness(words, how, true)
}

/** How far a look goes, in cells. */
const LOOK = 800
/** The first cell along a line from a place that is not air, as a pair of eyes there would meet it. */
function look(from: readonly number[], to: readonly number[]): { at: number[] | null; kind: number; far: number } {
  const long = Math.hypot(...to)
  if (!Number.isFinite(long) || long === 0) return { at: null, kind: 0, far: LOOK }
  let last: number[] = []
  for (let far = 0; far <= LOOK; far += 0.5) {
    const c = from.map((v, a) => Math.floor(v + (to[a] / long) * far))
    if (c.every((v, a) => v === last[a])) continue
    last = c
    const kind = core.world_kind(c[0], c[1], c[2])
    if (kind) return { at: c, kind, far: Math.round(far) }
  }
  return { at: null, kind: 0, far: LOOK }
}

// ── People (#218) ────────────────────────────────────────────────────────
// Everyone in the world has a body here: a page says where its own is (it flies where it likes), and a seat's is
// moved by this process, a step at a time over the world's own cells, edits and all, so a body cannot be walked
// through a wall or off a roof. Nobody is asked who they are: a name is whoever used it last. Nothing of this is kept.
const MATERIALS = ['air', 'earth', 'rock', 'grass', 'sand', 'water', 'asphalt', 'concrete', 'brick', 'plaster', 'wood', 'glass', 'steel', 'leaves', 'roofing', 'lamp']
/** How tall a body is, how high its eyes, how fast it walks (cells a second), how high a step it takes and how far it will drop. */
const TALL = 18, EYES = 16, PACE = 13, CLIMB = 2, DROP = 30
/** How far off someone is told of (cells), and how far a voice carries. */
const NEAR = 400, EARSHOT = 300
/** Seconds after its last request that a seat's body is gone, and a page's after it last said where it was. */
const SEAT_STAYS = 180
/**
 * Seconds a page that has gone is still kept a place: a page loaded again is the same person (page/link.ts keeps its
 * id), but it is silent for longer than PAGE_STAYS while it loads, and what a rule gave them (flight, a coat) and
 * the thing in their hand went with them (#366). So for this long what they held is nobody else's and stays out of
 * the world, and what their body can do and how it looks are kept; then the thing is put down where they stood.
 */
const AWAY_KEPT = 600
/** Pages that have gone, by id: when, where they stood, and how a rule had them look. */
const away = new Map<string, Away>()
const folk = new Map<string, Body>()
/** Where everybody stands: the town's residents go round them (residents.ts), here as on every page. */
const standing = () => [...folk.values()].map((p) => p.at)
const voices: Voice[] = []
/** What has gone off lately: the town's residents are moved by it, by their rule (residents.ts). */
const shocks: Shock[] = []
let spoken = 0
const solid = (x: number, y: number, z: number) => core.world_kind(x, y, z) !== 0
/** Where feet come to rest in a column, coming to it at a height: on the ground there, up a step of two cells, or down a drop; null where there is no room to stand or the drop is too far. */
function footing(x: number, y: number, z: number) {
  x = Math.round(x); y = Math.round(y); z = Math.round(z)
  for (let up = 0; up <= CLIMB; up++) {
    let feet = y + up, room = true
    for (let k = 0; k < TALL && room; k++) room = !solid(x, feet + k, z)
    if (!room) continue
    let fell = 0
    while (!solid(x, feet - 1, z) && fell <= DROP) { feet--; fell++ }
    return fell > DROP ? null : feet
  }
  return null
}
const COMPASS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west']
/** Which way something lies from a place, as a word: north is -z, east is +x. */
const bearing = (dx: number, dz: number) => COMPASS[((Math.round(Math.atan2(dx, -dz) / (Math.PI / 4)) % 8) + 8) % 8]
/** A number for a move as it is set, never one given before: a page or a viewer that hears it takes it for new, though it is the same move cleared and set again. */
let moveNumbered = 0
const moveNumber = () => (moveNumbered = Math.max(Date.now(), moveNumbered + 1))
/** How far (ms) a page's numbering of its tellings may run ahead of the time passed here since the first one heard. */
const SEQ_AHEAD = 10000
/** How far each stranger's word of where they are is taken (rules/honest-place.ts). `places.honest(by, performance.now())`: whether their nearness to something may be gone by. */
const places = honestPlaces()
/** What a body is doing with its limbs (page/moves.ts), as pages are told it: its name, or its keys when it has none (those once a second and when it changes, not with every step), when it began and what it is aimed at. */
const doing = (p: Body, now: number): Pick<Someone, 'move'> => {
  // A rule's move first; else the emote someone at a page chose for themselves (#1968), told in the same form.
  // (A rule's move an emote has taken over from is over for good: told again when the emote ends, it would be played again.)
  if (!p.move || p.move.over) return p.emote?.on ? { move: { n: p.emote.since, since: p.emote.since, name: p.emote.name } } : {}
  const whole = !p.move.name && (p.move.told !== p.move.n || now - p.move.toldAt! > 1000) // (`told` and `toldAt` are set together.)
  if (whole) { p.move.told = p.move.n; p.move.toldAt = now }
  return { move: { n: p.move.n, since: p.move.since, ...(p.move.name ? { name: p.move.name } : whole ? { keys: p.move.data } : {}), ...(p.move.aim ? { aim: p.move.aim } : {}) } }
}
/** The body someone at a page wears, said once a second and when it changes, not with every place they are at. */
const wears = (p: Person, now: number) => { if (!p.skin || now - (p.skinAt ?? 0) < 1000) return {}; p.skinAt = now; return { skin: p.skin } }
/** Monotonic simulation clock in ms driven by the physics loop's capped `bodies_last_dt` (`world.clock`), paused during core hot-swap. */
let worldClockMs = 0
function simNow() {
  return worldClockMs
}
// The donor packs (sfDonorSkins), each named in full: the server's packaging (scripts/packages.ts) ships what it can read here.
const DONOR_PACKS = {
  'player-one': new URL('./sf/characters/player-one.chr', import.meta.url),
  'npc-s03-doorsmash-rider': new URL('./sf/characters/npc-s03-doorsmash-rider.chr', import.meta.url),
  'resident-01-tech-founder': new URL('./sf/characters/resident-01-tech-founder.chr', import.meta.url),
}
/** A clip as the packer wrote it into a pack's header. */
interface Clip { name: string; duration: number; loop?: boolean }
/** A donor pack's clips (names and lengths), read from its header alone; none where it cannot be read. */
function packClips(slug: string): Clip[] {
  try {
    const file = openSync(fileURLToPath(DONOR_PACKS[slug as keyof typeof DONOR_PACKS]), 'r') // (One with no name there is not read, and is said below: test/emotes.mjs sees that none is missing.)
    try {
      const head = Buffer.alloc(8)
      readSync(file, head, 0, 8, 0)
      const header = Buffer.alloc(Math.min(head.readUInt32LE(4), 4 << 20))
      readSync(file, header, 0, header.length, 8)
      return JSON.parse(header.toString('utf8')).clips
    } finally { closeSync(file) }
  } catch (err) {
    console.warn(`the pack ${slug} could not be read, so none of its clips can be asked for by name: ${err instanceof Error ? err.message : err}`)
    return []
  }
}
// Every donor's clips are names a rule may use; only the player's pack has the emotes a page may ask for (page/emotes.ts).
const emotes = new Set(learnEmotes(packClips(SF_PLAYER_SKIN)).map((e) => e.name))
{
  let packed: ReturnType<typeof sfPackedRoster> = { residents: [], specialists: [] }
  try { packed = sfPackedRoster(JSON.parse(readFileSync(new URL('./sf/characters/manifest.json', import.meta.url), 'utf8'))) } catch (err) {
    console.warn(`the character manifest could not be read: ${err instanceof Error ? err.message : err}`)
  }
  for (const slug of sfDonorSkins(packed.residents, new Set(packed.specialists))) if (slug !== SF_PLAYER_SKIN) learnClips(packClips(slug), true)
}
/** Who holds what (rules/holding.ts): set where the rules are, below. What a hand carries is part of how its figure looks. */
let grasp: ReturnType<typeof holding> | null = null
const tell = (p: Body) => { const now = Date.now(), sim = simNow(); blow.seen(p, now); const s = placed(p, steppedAt, now); hits.seen(p); const sits = s.riding ? driven.passenger(p.by) : undefined, radio = s.riding ? driven.radio(p.by) : undefined; parentPort.postMessage({ here: { by: p.by, name: p.name, at: p.at, yaw: p.yaw, t: s.t, n: s.n, ...(s.riding ? { riding: s.riding } : p.lostRide ? { lostRide: p.lostRide } : {}), ...(sits ? { sits } : {}), ...(radio ? { radio } : {}), walking: p.goal && !p.aloft ? 1 : 0, down: p.down > sim, flinch: p.flinch > sim, seat: p.seat, gone: p.gone, ...(p.frame ? { frame: p.frame } : {}), ...(p.aloft ? { aloft: true } : {}), ...(grasp?.carried(p.by) ? { look: { ...(p.look ?? {}), carry: grasp.carried(p.by) } } : p.look ? { look: p.look } : {}), ...(p.was !== undefined ? { was: p.was, stride: p.stride } : {}), ...wears(p, now), ...harm.told(p.by), ...(p.act ? { act: p.act } : {}), ...doing(p, now), ...(p.thinking ? { thinking: true } : {}), ...(p.struck && now - p.struck.t < 1500 ? { struck: p.struck } : {}) } as Someone }) } // (As a page is told of them: page/told.ts says a little less of some of it than is kept here.)
const state = (p: Person) => ({ name: p.name, at: p.at.map(Math.round), yaw: Number(p.yaw.toFixed(3)), facing: COMPASS[((Math.round(p.yaw / (Math.PI / 4)) % 8) + 8) % 8], walking: !!p.goal, ...(p.goal ? { to: p.goal } : {}), ...(p.stopped ? { stopped: p.stopped } : {}), down: p.down > simNow() })
/** A blast near people: those close are knocked off their feet for a few seconds, those further off flinch. Close page bodies take a damage contact. `whose` it is decides whom it reaches (rules/harm.ts; false: no player's). */
function shock(at: Vec3, radius: number, by: string | null = null, whose: Doer = by) {
  const now = Date.now(), sim = simNow()
  shocks.push({ at, radius, t: now / 1000 })
  while (shocks.length > 32 || (shocks.length && now / 1000 - shocks[0].t > 60)) shocks.shift()
  emitWorldStimulus('blast', at, {
    radius: Math.max(450, Math.min(1200, (Number(radius) || 8) * 80)),
    actorId: typeof by === 'string' && by ? by : null,
    suspectId: typeof by === 'string' && by ? by : null,
    now,
  })
  for (const p of folk.values()) {
    const far = Math.hypot(p.at[0] - at[0], p.at[1] + 9 - at[1], p.at[2] - at[2])
    if (far < blastReach(radius) && !hits.out(p.by) && harm.strikes(whose, p.by, now)) {
      hits.struck(p.by, now)
      p.down = sim + 3500; p.goal = null; p.stopped = 'knocked down by a blast: on your feet again in a few seconds'
      if (!p.rule && !p.seat) parentPort.postMessage({ blow: {
        by: p.by, down: 3.5,
        hit: { damage: { kind: 'explosion', radius, distance: far }, from: { x: p.at[0], z: p.at[2] } },
      } })
    } else if (far < radius * 6 + 60) p.flinch = sim + 1500
    else continue
    tell(p)
  }
}
/** Until when the world is stepped for shots on their way, though no body moves (rules/shooting.ts). */
let shotsUntil = 0
/** What people's weapons fired (rules/shooting.ts), done as a page alone does it: what they break is the world's, and a car's dents and panes are its record's. */
const shoot = (shooting as (given: Knowing<ShootingOptions, OwnShots>) => ReturnType<typeof shooting>)({
  core: () => core, look, alive, may: (by, shot) => harm.reaches(by, shot), hit: (by, id) => harm.hit(by, id),
  told: (n) => told(n, false),
  carved: (rows, at) => { const words = [1, rows.length, ...rows.flat()]; put(core, words); witness(words, 'loose'); told(core.bodies_release(...at, 0), false, 'loose', rows) },
  dent: (ref, a, hit) => {
    const d = ensureDamage(a)
    if (keepImpact(d.impacts, { at: worldHitToVehicleLocal(hit.at, a.pose ?? a.born, a.bornLow ?? a.origLow, a.origLow, a.bornCom), speed: round3(hit.speed), push: round3(hit.push) })) commitDamage(ref, a)
  },
  pane: (ref, a, hit) => {
    if (hit === 'repair' || !isBulletGlassEvent(hit)) return false
    ensureDamage(a).bulletGlass = nextBulletGlass(a.damage!.bulletGlass, hit)
    commitDamage(ref, a)
    return true
  },
  // A bang, not a blast: people start at it and nobody is knocked down. One of a burst is enough.
  heard: (at, radius) => {
    const now = Date.now(), last = shocks.findLast((s) => s.kind === 'gunshot')
    if (last && now / 1000 - last.t < 0.35 && Math.hypot(...last.at.map((v, i) => v - at[i])) < 60) return
    shocks.push({ at, radius, t: now / 1000, kind: 'gunshot' })
    while (shocks.length > 32) shocks.shift()
    emitWorldStimulus('gunshot', at, { now })
  },
})
/** The highest place to stand within six metres of where the land's rule puts the ground or a roof: on a heap, if one lies there. Or null. */
function stand(x: number, z: number) {
  const ground = core.roof_at(x, z)
  for (let y = ground + 60; y > ground - 60; y--) if (solid(x, y - 1, z) && footing(x, y, z) === y) return y
  return null
}
/** Where a seat that joins is set down, before room is found for it: where it asked, else near the start. */
const joinAt = (m: { at?: Ground }): Ground => { if (m.at) return m.at; const a = arrival(), spread = (spoken + folk.size * 7) % 40; return GROUND && a ? [Math.round(a[0]) + spread, Math.round(a[a.length - 1])] : [690 + spread, 4009] }
/** What a seat asks about its own body. Answers what came of it, or `error`. */
function seat(m: Seating) {
  const now = Date.now()
  let p = folk.get(m.by)
  // A rule's actor is the rule's alone: nobody outside takes its body by using its name.
  if (p?.rule) return { error: 'that name is an actor of one of the world\'s rules: use another' }
  if (m.op === 'join') {
    // On the pavement north of where the town starts (in a released world, by where one arrives), unless a place is
    // given; at the height the world has ground there.
    const [jx, jz] = joinAt(m)
    const [x, z] = getting.room(jx, jz, p, (x: number, z: number) => stand(x, z) !== null) as Ground
    const feet = stand(x, z)
    if (feet === null) return { error: 'there is no room to stand there' }
    p = { by: m.by, name: m.by, seat: true, at: [x, feet, z], yaw: m.yaw ?? Math.PI, goal: null, stopped: '', down: 0, flinch: 0, last: now, told: 0 }
    folk.set(m.by, p)
    tell(p)
    return { you: state(p) }
  }
  // A page's body may speak, and be told who and what is around it; everything else a body does here is a seat's.
  if (!p || (!p.seat && !['say', 'around', 'me'].includes(m.op))) return { error: 'nobody of that name has a body here: POST /world/join first' }
  p.last = now
  if (m.op === 'leave') { folk.delete(m.by); p.gone = true; leaveHeld(p); tell(p); return { left: true } }
  if (m.op === 'walk') {
    if (p.down > simNow()) return { error: 'you are on the ground: wait a few seconds' }
    p.goal = [m.to[0], m.to[1]]; p.stopped = ''; p.path = undefined; p.noWay = undefined
    const far = Math.hypot(m.to[0] - p.at[0], m.to[1] - p.at[2])
    p.yaw = Math.atan2(m.to[0] - p.at[0], -(m.to[1] - p.at[2]))
    return { you: state(p), far: Math.round(far), seconds: Math.round(far / PACE) }
  }
  if (m.op === 'turn') { p.yaw = m.yaw; tell(p); return { you: state(p) } }
  if (m.op === 'say') {
    const v = { n: ++spoken, by: p.by, name: p.name, text: m.text, at: p.at.map(Math.round), t: now }
    voices.push(v)
    if (voices.length > 400) voices.shift()
    parentPort.postMessage({ said: v })
    happen('said', { by: p.by, name: p.name, text: m.text, at: v.at })
    if (SHOUT_RE.test(m.text)) emitWorldStimulus('shout', v.at, { actorId: p.by, now })
    return { said: v.n }
  }
  if (m.op === 'me') return { you: state(p) }
  if (m.op === 'around') {
    const within = Math.min(m.within || NEAR, 1200), people: { name: string; what: string; at: number[]; far: number; towards: string; doing: string }[] = [], sim = simNow()
    for (const o of folk.values()) {
      if (o === p) continue
      const dx = o.at[0] - p.at[0], dz = o.at[2] - p.at[2], far = Math.hypot(dx, dz, o.at[1] - p.at[1])
      if (far <= within) people.push({ name: o.name, what: o.rule ? 'an actor of a rule' : o.seat ? 'in a seat' : 'at a page', at: o.at.map(Math.round), far: Math.round(far), towards: bearing(dx, dz), doing: o.down > sim ? 'on the ground' : o.thinking ? 'thinking' : o.goal ? 'walking' : 'standing' })
    }
    // The town's residents, or San Francisco's shared pedestrians (sf-walks.mjs), at the realm's hour & rain.
    let town: { far: number; towards: string; doing: string; archetype?: string; activity?: string; lod?: number }[]
    if (GROUND) {
      ensureSfSquares(p.at[0], p.at[2])
      const { people: sfPeople } = sfWalks.query([p.at[0], p.at[2]], { reach: Math.min(within, 400), t: now / 1000, hour: hourNow(), rain: rainNow(), taken, shocks, feetAt: sfFeetAt })
      town = sfPeople.map((r) => ({ far: Math.round(r.dist), towards: bearing(r.at[0] - p.at[0], r.at[2] - p.at[2]), doing: r.down > 0.5 ? 'on the ground' : r.flinch > 0.5 ? 'shrinking from a blast' : r.waiting ? 'waiting at a crossing' : r.walking > 0.5 ? 'walking' : 'standing', archetype: r.archetype, activity: r.activity, lod: r.lod })).filter((r) => r.far <= within).sort((a, b) => a.far - b.far)
    } else {
      const found: Resident[] = [], n = residents(core, [p.at[0], p.at[2]], Math.min(within, 400), now / 1000, hourNow(), found, shocks, taken, standing())
      town = found.slice(0, n).map((r) => ({ far: Math.round(Math.hypot(r.at[0] - p.at[0], r.at[2] - p.at[2])), towards: bearing(r.at[0] - p.at[0], r.at[2] - p.at[2]), doing: r.down > 0.5 ? 'on the ground' : r.flinch > 0.5 ? 'shrinking from a blast' : r.walking > 0.5 ? 'walking' : r.reading > 0.5 ? 'reading a phone' : 'standing' })).filter((r) => r.far <= within).sort((a, b) => a.far - b.far)
    }
    const heard = voices.filter((v) => v.n > (m.since || 0) && v.by !== p.by && Math.hypot(v.at[0] - p.at[0], v.at[1] - p.at[1], v.at[2] - p.at[2]) <= EARSHOT).map((v) => ({ n: v.n, name: v.name, text: v.text, far: Math.round(Math.hypot(v.at[0] - p.at[0], v.at[2] - p.at[2])), seconds_ago: Math.round((now - v.t) / 1000) }))
    // What the eyes meet, level, the eight ways round.
    const eye = [Math.round(p.at[0]) + 0.5, p.at[1] + EYES + 0.5, Math.round(p.at[2]) + 0.5]
    // And how far the body could walk each way before something stopped it (a look at eye height goes over a parked car).
    const walks = (dx: number, dz: number) => { let y = p.at[1], far = 0; for (; far < 200; far++) { const feet = footing(p.at[0] + dx * (far + 1), y, p.at[2] + dz * (far + 1)); if (feet === null) break; y = feet } return far }
    const sees = COMPASS.map((to, k) => { const a = k * Math.PI / 4, way = [Math.sin(a), 0, -Math.cos(a)], met = look(eye, way); return { to, far: met.far, meets: met.at ? MATERIALS[met.kind & 15] : 'nothing', walk: walks(way[0], way[2]) } })
    return { you: state(p), people: people.sort((a, b) => a.far - b.far), residents: { near: town.length, nearest: town.slice(0, 8) }, heard, heard_up_to: spoken, sees }
  }
  return { error: 'not something a body does' }
}
// ── Residents a rule takes as its own (#218, for #264) ──────────────────────
// The town's residents are a rule of place and time (page/residents.ts): nobody moves them and nobody can tell one
// anything. A rule of the world is told of those near people, each by an id that is the same from one telling to
// the next, and may take one: from then on that resident is the rule's actor, standing where they stood, facing
// as they faced, in the same clothes and the same step, and every page leaves them out of the town's rule (the
// actor's `here` says who it was). Let go, the body walks back to where its round has got to and is a resident again.
/** The most residents the world's rules may hold at once, the most a rule is told of, and how near a person one must be to be told of (cells). */
const TAKEN_MOST = 128, TOLD_MOST = 64, TOLD_WITHIN = 320
/** How long one let go has to walk back to its round before it is simply back on it (ms), and how fast it goes (cells a second). */
const BACK_WITHIN = 45_000, BACK_PACE = 22
/** Who is off their round, by the rule's own number for them: the body that is them meanwhile. */
const taken = new Map<number, Body>()
const residentId = (seed: number) => `r${(seed >>> 0).toString(36)}`
/** The residents near people now (nearest first), found again four times a second at most. */
function townNear(now: number) {
  if (now - town.at < 250) return town
  const by = new Map<string, Neighbour>(), found: Resident[] = []
  let persons = 0
  for (const p of folk.values()) {
    if (p.rule || persons++ >= 8) continue
    if (GROUND) {
      ensureSfSquares(p.at[0], p.at[2])
      const { people: sfPeople } = sfWalks.query([p.at[0], p.at[2]], { reach: TOLD_WITHIN, t: now / 1000, hour: hourNow(), rain: rainNow(), taken, shocks, feetAt: sfFeetAt })
      for (const r of sfPeople) {
        const far = r.dist, id = r.id, old = by.get(id)
        if (far <= TOLD_WITHIN && (!old || far < old.far)) {
          by.set(id, { id, seed: r.seed, home: [...r.home], at: [...r.at], yaw: r.yaw, stride: r.stride, walking: r.walking > 0.5, archetype: r.archetype, activity: r.activity, lod: r.lod, far })
        }
      }
      continue
    }
    const n = residents(core, [p.at[0], p.at[2]], TOLD_WITHIN, now / 1000, hourNow(), found, shocks, taken, standing())
    for (let i = 0; i < n; i++) {
      const r = found[i], far = Math.hypot(r.at[0] - p.at[0], r.at[2] - p.at[2]), id = residentId(r.seed), old = by.get(id)
      if (far <= TOLD_WITHIN && (!old || far < old.far)) by.set(id, { id, seed: r.seed, home: [...r.home], at: [...r.at], yaw: r.yaw, stride: r.stride, walking: r.walking > 0.5, far })
    }
  }
  const list = [...by.values()].sort((a, b) => a.far - b.far).slice(0, TOLD_MOST)
  return (town = { at: now, list, by: new Map(list.map((r) => [r.id, r])) })
}
/** The residents a rule is told of: who, where, how they face, whether they walk, and how far the nearest person is. */
const townTold = () => townNear(Date.now()).list.map((r) => ({ id: r.id, at: r.at.map(Math.round), yaw: Number(r.yaw.toFixed(2)), walking: r.walking, near: Math.round(r.far), ...(r.archetype ? { seed: r.seed, archetype: r.archetype, activity: r.activity, lod: r.lod, home: r.home } : {}), ...looksOf(r.seed) }))
/** What a resident looks like by their own number (page/wear.ts `ownLook`), kept for those lately asked about. */
const looked = new Map<number, { look: Look; tall: number; broad: number }>()
const looksOf = (seed: number) => { let l = looked.get(seed); if (!l) { if (looked.size > 512) looked.clear(); looked.set(seed, l = ownLook(seed)) } return l }
/** A resident becomes a body of a rule's, where they are this moment; or why not. */
function take(rule: RuleRef, short: string, id: unknown, now: number, wrong: Wrong): Body | null {
  const r = typeof id === 'string' ? townNear(now).by.get(id) : undefined
  if (!r) { wrong(`no resident "${String(id).slice(0, 16)}" is near anyone now: world.residents says who is`); return null }
  if (taken.has(r.seed)) { wrong(`resident "${r.id}" is somebody's actor already`); return null }
  if (taken.size >= TAKEN_MOST) { wrong(`the world's rules hold ${TAKEN_MOST} residents already: let one go first`); return null }
  // Where they are now, not a quarter of a second ago: nobody should see them jump.
  let live: { at: Vec3; yaw: number; stride: number }
  if (GROUND) {
    ensureSfSquares(r.home[0], r.home[1])
    live = sfWalks.whereabouts(r.seed, r.home, now / 1000, hourNow(), rainNow(), { shocks, feetAt: sfFeetAt }) ?? r
  } else {
    const fresh: Resident[] = [], n = residents(core, [r.at[0], r.at[2]], 60, now / 1000, hourNow(), fresh, shocks, taken, standing())
    live = fresh.slice(0, n).find((f) => f.seed === r.seed) ?? r
  }
  const p: Body = { by: `${rule.id}/${short}`, short, rule: rule.id, name: '', seat: true, at: [...live.at], yaw: live.yaw, goal: null, stopped: '', down: 0, flinch: 0, last: now, told: 0, was: r.seed, home: [...r.home], stride: live.stride }
  folk.set(p.by, p); taken.set(r.seed, p); town.at = 0
  return p
}
/** A taken resident is let go: nobody's any more, it walks back to its round. */
function release(p: Person) {
  p.rule = '~'; p.name = ''; p.look = undefined; p.move = undefined; p.stopped = ''
  p.follow = undefined; p.path = undefined; p.noWay = undefined; p.goalY = undefined
  p.pace = BACK_PACE; p.back = simNow() + BACK_WITHIN
  tell(p)
}
/** A body on its way back: towards where its round has got to; there (or out of time), it is a resident again. Says whether it has gone. */
function goingBack(p: Returning, now: number, sim = simNow()) {
  let w: { at: Vec3; yaw: number } | null
  if (GROUND) {
    ensureSfSquares(p.home[0], p.home[1])
    w = sfWalks.whereabouts(p.was, p.home, now / 1000, hourNow(), rainNow(), { feetAt: sfFeetAt })
  } else {
    w = whereabouts(core, p.home, now / 1000)
  }
  const far = w ? Math.hypot(w.at[0] - p.at[0], w.at[2] - p.at[2]) : 0
  if (!w || far < 2 || sim > p.back) { folk.delete(p.by); taken.delete(p.was); town.at = 0; p.gone = true; tell(p); return true }
  p.goal = [w.at[0], w.at[2]]
  return false
}
/** What is to be kept of the rules' people over a restart (the server writes it beside the world's file): each rule's actors as they stand. */
/** What a kept actor could do, read back: only the numbers a body has, each within its range. */
const canKept = (c: { [k in Powers]?: number } | null | undefined): Person['can'] | undefined | null => { if (!c || typeof c !== 'object') return null; const out: Person['can'] = {}; for (const k of ['jump', 'climb', 'fly', 'fall'] as const) if (Number.isFinite(c[k])) out[k] = Math.max(CAN[k][0], Math.min(CAN[k][1], c[k]!)); return Object.keys(out).length ? out : null }
/** What a body can do besides walk. */
type Powers = 'jump' | 'climb' | 'fly' | 'fall'
const actorsKept = () => {
  const out: Record<string, object[]> = {}
  for (const p of folk.values()) if (p.rule && p.rule !== '~') {
    const seat = driven.seatOf(p.by)
    ;(out[p.rule] ??= []).push({
      id: p.short, name: p.name, at: p.at, yaw: p.yaw, pace: p.pace, can: p.can, aloft: p.aloft || undefined,
      look: p.look, goal: p.goal, ...(Number.isFinite(p.goalY) ? { goalY: p.goalY } : {}),
      ...(p.reach ? { reach: p.reach } : {}),
      ...(p.follow ? { follow: { by: p.follow.by, flee: !!p.follow.flee, keep: p.follow.keep } } : {}),
      ...(seat ? { seat } : {}),
      was: p.was, home: p.home,
      ...(p.move?.stays ? { move: { name: p.move.name, keys: p.move.data, aim: p.move.aim, ...(p.move.aimAt ? { aimAt: p.move.aimAt } : {}) } } : {}),
    })
  }
  return out
}
/** A rule's actors as they were kept, put back before the rule starts again. What was kept is read as anything from outside is. */
function actorsBack(ruleId: string, actors: unknown, now: number) {
  /** An actor as the file is taken to have it. Any of it may be missing or something else: each is looked at before it is used (a number by Number.isFinite, which TypeScript does not follow). */
  type Back = { [k in 'id' | 'name' | 'at' | 'home' | 'goal' | 'aloft' | 'look' | 'seat']?: unknown } & { [k in 'yaw' | 'was' | 'goalY' | 'reach' | 'pace']: number } & {
    follow?: { by: unknown; flee: unknown; keep: number } | null; can?: { [k in Powers]?: number } | null; move?: { name?: unknown; keys?: unknown; aim?: unknown; aimAt?: unknown } | null
  }
  const three = (a: unknown): a is Vec3 => Array.isArray(a) && a.length === 3 && a.every((v) => Number.isFinite(v) && Math.abs(v) < 2 ** 30)
  for (const a of (Array.isArray(actors) ? actors.slice(0, 64) : []) as (Back | null)[]) {
    if (!a || typeof a.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,23}$/.test(a.id) || !three(a.at) || !Number.isFinite(a.yaw)) continue
    const was = Number.isInteger(a.was) && three(a.home) && !taken.has(a.was) ? a.was : undefined
    const follow = a.follow && typeof a.follow === 'object' && typeof a.follow.by === 'string' && a.follow.by.length <= 64
      ? { by: a.follow.by, flee: a.follow.flee === true, keep: Number.isFinite(a.follow.keep) ? Math.max(4, Math.min(2000, a.follow.keep)) : (a.follow.flee ? 150 : 15) }
      : undefined
    const p: Body = {
      by: `${ruleId}/${a.id}`, short: a.id, rule: ruleId, name: typeof a.name === 'string' ? text(a.name, 24) : a.id, seat: true,
      at: [...a.at], yaw: a.yaw,
      goal: Array.isArray(a.goal) && a.goal.length === 2 && a.goal.every(Number.isFinite) ? a.goal as Ground : null,
      ...(Number.isFinite(a.goalY) ? { goalY: a.goalY } : {}),
      ...(Number.isFinite(a.reach) && a.reach > 0 ? { reach: Math.min(REACH_MOST, a.reach) } : {}),
      ...(follow ? { follow } : {}),
      stopped: '', down: 0, flinch: 0, last: now, told: 0,
      ...(Number.isFinite(a.pace) ? { pace: Math.max(0, Math.min(PACE_MOST, a.pace)) } : {}),
      ...(canKept(a.can) ? { can: canKept(a.can)! } : {}),
      ...(a.aloft === true ? { aloft: true } : {}),
      ...(was !== undefined ? { was, home: [...a.home as Vec3], stride: 0 } : {}),
    }
    if (a.look && typeof a.look === 'object') p.look = lookOf(a.look)
    // A move it was held in (sitting, aiming, going round and round): it is in it still, at its end. (There is a `move` only where there was an `a.move`.)
    const move = a.move && typeof a.move === 'object' ? moveOf(typeof a.move.name === 'string' ? a.move.name : a.move.keys) : null
    if (move && (move.hold || move.loop)) p.move = { n: moveNumber(), since: now - lengthOf(move) * 1000, simSince: simNow() - lengthOf(move) * 1000, ...(typeof a.move!.name === 'string' ? { name: moveName(a.move!.name)! } : { data: move }), long: lengthOf(move), stays: true, aim: three(a.move!.aim) ? a.move!.aim : undefined, ...(typeof a.move!.aimAt === 'string' && a.move!.aimAt.length <= 64 ? { aimAt: a.move!.aimAt } : {}) }
    folk.set(p.by, p)
    if (was !== undefined) taken.set(was, p)
    if (typeof a.seat === 'string') driven.restoreSeat(p.by, a.seat, ruleId, now)
    tell(p)
  }
}

/** The middle of someone, for aiming at: lower when they are on the ground. */
const middle = (p: Person, sim: number): Vec3 => [Math.round(p.at[0] * 10) / 10, Math.round(p.at[1]) + (p.down > sim ? 3 : 10), Math.round(p.at[2] * 10) / 10]
/** A body whose move is aimed turns to what it is aimed at while the move lasts, and its aim goes with whoever it is aimed at. Says whether anything changed. */
function turned(p: Person, sim: number) {
  const m = p.move
  if (!m?.aim || !(m.stays || sim - (m.simSince ?? m.since) < m.long * 1000)) return false
  let changed = false
  if (m.aimAt) {
    const them = folk.get(m.aimAt)
    if (!them) m.aimAt = undefined
    else { const at = middle(them, sim); if (Math.hypot(at[0] - m.aim[0], at[1] - m.aim[1], at[2] - m.aim[2]) > 1) { m.aim = at; changed = true } }
  }
  // Standing, the whole body faces it. Walking, it faces where it goes, and the page turns chest and head (people.ts).
  if (!p.goal && p.down <= sim) {
    const dx = m.aim[0] - p.at[0], dz = m.aim[2] - p.at[2]
    if (Math.hypot(dx, dz) > 3) { const yaw = Math.atan2(dx, -dz); let by = yaw - p.yaw; by -= Math.round(by / (Math.PI * 2)) * Math.PI * 2; if (Math.abs(by) > 0.03) { p.yaw = yaw; changed = true } }
  }
  return changed
}
/** What is in a body's way at a place, for the telling: the first thing from the knees up, or a drop. */
const inTheWay = (x: number, y: number, z: number) => { for (let k = 0; k < TALL; k++) { const kind = core.world_kind(Math.round(x), Math.round(y) + CLIMB + k, Math.round(z)); if (kind) return `${MATERIALS[kind & 15]} in the way` } return 'a drop too far to step down' }
// ── Living-City AI (#164) ────────────────────────────────────────────────────
// Lazily instantiated per world so idle worlds pay zero cost; stepped at ~3.3 Hz
// (every 3rd 100 ms tick) while NPCs, active witness chains, or BOLOs exist.
const SOCIAL_ACTIONS = new Set(['greet', 'antagonize', 'defuse', 'intimidate', 'apologize', 'bribe'])
const STIMULUS_SET = new Set<string>(STIMULUS_KINDS)
const STIMULI_A_SECOND = 8, SOCIALS_A_SECOND = 8, SMART_OBJECTS_PER_RULE = 16
const SMART_OBJ_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/
const CITY_FACINGS = ['south', 'north', 'east', 'west']
const SHOUT_RE = /!|[A-Z]{4,}/
const EMPTY_CITY_MOOD = Object.freeze({ dominant: 'calm', counts: Object.freeze({ calm: 0, warm: 0, wary: 0, annoyed: 0, angry: 0, alarmed: 0 }), panicRatio: 0, totalNpcs: 0 })
const EMPTY_CITY_BRIEF = directorCityBrief({ maxHeat: 0, districtHeat: {}, activeWitnesses: [], crowdMood: EMPTY_CITY_MOOD, recentEvents: [], madeAffordances: [] })
let livingCity: LivingCity | null = null
/** What rules are told of the city, for a fifth of a second. */
let cityCache: { at: number; data: CityTold } | null = null
let cityDispatchDirty = false
const syncedNpcs = new Set<string>()
const syncedPlayers = new Set<string>()
const thingMeta = new Map<string, ThingAsked>()
const ruleSmartObjects = new Map<string, Set<string>>()
/** The city as a rule reads it (`world.city`). */
interface CityTold {
  now: number; heat: number; districts: Record<string, DistrictHeat>; witnesses: DirectorSummary['activeWitnesses']; mood: DirectorSummary['crowdMood']
  smartObjects: (DirectorSummary['madeAffordances'][number] & { at?: number[] })[]; recentEvents: DirectorSummary['recentEvents']; directorBrief: string
}

function ensureLivingCity() {
  if (livingCity) return livingCity
  livingCity = createLivingCity({
    onBulletin: bulletin => parentPort.postMessage({ bulletin }),
    kind: (x, y, z) => core.world_kind(x, y, z),
    now: () => Date.now(),
    districtOf: () => (realmIs?.name ? String(realmIs.name) : 'downtown'),
    weatherOf: () => {
      const rain = rainNow()
      const h = hourNow()
      const night = h < 6 || h >= 20
      return { rain, night, label: rain > 0.3 ? 'rain' : night ? 'night' : 'clear' }
    },
  })
  return livingCity
}

function invalidateCity() { cityCache = null }

/** Syncs `folk` actors and players into `livingCity` without mutating `folk`. */
function syncLivingFolk(now = Date.now()) {
  if (!livingCity) return
  for (const p of folk.values()) {
    if (p.gone) continue
    if (p.rule && p.rule !== '~') {
      if (livingCity.getNpc(p.by)) livingCity.updateNpc(p.by, { pos: p.at, yaw: p.yaw })
      else livingCity.registerNpc(p.by, { pos: p.at, yaw: p.yaw, name: p.name || p.short, now })
      syncedNpcs.add(p.by)
    } else if (!p.rule) {
      if (livingCity.getPlayer(p.by)) livingCity.updatePlayer(p.by, { pos: p.at, yaw: p.yaw, look: p.look ?? null, now })
      else livingCity.registerPlayer(p.by, { pos: p.at, yaw: p.yaw, look: p.look ?? null, now })
      syncedPlayers.add(p.by)
    }
  }
  for (const id of [...syncedNpcs]) {
    const p = folk.get(id)
    if (!p || p.gone || !p.rule || p.rule === '~') { livingCity.removeNpc(id); syncedNpcs.delete(id) }
  }
  for (const id of [...syncedPlayers]) {
    const p = folk.get(id)
    if (!p || p.gone || p.rule) { livingCity.removePlayer(id); syncedPlayers.delete(id) }
  }
}

/** Emits a world-level stimulus into `livingCity` (blasts, crashes, shouts). */
function emitWorldStimulus(kind: StimulusKind, pos: number[], opts: Omit<StimulusAsk, 'kind' | 'pos'> = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now()
  const lc = ensureLivingCity()
  syncLivingFolk(now)
  const res = lc.emitStimulus({ ...opts, kind, pos, now })
  cityDispatchDirty = true
  invalidateCity()
  return res
}

/** Registers a player-made thing in `livingCity` when it has explicit or inferred affordances. */
function syncMadeThingToCity(thing: ThingAsked, { emit = false, now = Date.now() }: { emit?: boolean; now?: number } = {}) {
  if (!thing || typeof thing !== 'object' || !thing.id) return
  const prev = thingMeta.get(thing.id)
  const merged = prev ? { ...prev, ...thing } : { ...thing }
  thingMeta.set(thing.id, merged)
  const rawAff = merged.affordances ?? (merged.behaviour as { affordances?: unknown } | undefined)?.affordances ?? null
  const inferred = rawAff == null && merged.name ? inferAffordances({ name: merged.name, size: merged.size ?? [16, 16, 16] }).slots : []
  if (rawAff != null || inferred.length > 0) {
    const lc = ensureLivingCity()
    syncLivingFolk(now)
    lc.registerMadeThing({
      id: merged.id,
      name: merged.name || merged.id,
      at: merged.at ?? [0, 0, 0],
      size: merged.size ?? [16, 16, 16],
      facing: merged.facing ?? 'south',
      by: merged.by ?? null,
      affordances: rawAff ?? inferred,
      emitStimulus: emit,
      now,
    })
    invalidateCity()
  } else if (emit && livingCity && Array.isArray(merged.at)) {
    syncLivingFolk(now)
    livingCity.emitStimulus({ kind: 'made_thing', pos: merged.at, actorId: merged.by ?? null, now, meta: { objectId: merged.id, name: merged.name || merged.id } })
    invalidateCity()
  }
}

function removeMadeThingFromCity(id: string) {
  thingMeta.delete(id)
  if (!livingCity) return
  livingCity.unregisterMadeThing(id)
  invalidateCity()
}

let extraction: ReturnType<typeof createExtraction> | null = null
let extractionPhase: ExtractionPhase | 'stopped' = 'stopped'
const games = new Map<string, { rules: MiniGameRule[]; run: ReturnType<typeof miniGameRun>; since: number }>()

function installGame(owner: string, rules: MiniGameRule[]) {
  let count = rules.length
  for (const [key, game] of games) if (key !== owner) count += game.rules.length
  if (count > 64) throw new Error('This world already has its limit of mini-game rules')
  if (rules.length) games.set(owner, { rules, run: miniGameRun(rules), since: simNow() })
  else games.delete(owner)
  parentPort.postMessage({ minigame: { owner, rules, effects: [] } })
}

function advanceExtraction(event: Omit<ExtractionStep, 'now'> = {}) {
  const state = extraction!.advance({ ...event, now: simNow() })
  if (state.phase !== extractionPhase || event.collected !== undefined) {
    extractionPhase = state.phase
    parentPort.postMessage({ extraction: state })
  }
}

function extractionAsk(by: string, command: NonNullable<WorldAsk['extraction']>) {
  if (command.op === 'start') {
    extraction = createExtraction(command)
    extractionPhase = 'preparing'
    parentPort.postMessage({ extraction: extraction.snapshot() })
  } else if (command.op === 'stop') {
    extraction = null
    extractionPhase = 'stopped'
    parentPort.postMessage({ extraction: { phase: 'stopped', deadline: null, remaining: [] } })
  } else {
    const player = folk.get(by)
    if (!extraction || !player || player.gone) return 'Join the world and start an extraction first'
    if (command.collected && grasp!.of(by)?.thing !== command.collected) return 'Pick up the objective first'
    // A block is a 100-metre square, named "column,row" in world coordinates.
    const block = [player.at[0], player.at[2]].map(n => Math.floor(n / 1000)).join(',')
    advanceExtraction({ block, collected: command.collected, extract: command.extract })
  }
}

function tickGames(sim: number) {
  if (extraction && (extractionPhase === 'active' || extractionPhase === 'ready')) advanceExtraction()
  if (!games.size) return
  const vehicles: { id: string; x: number; y: number; z: number }[] = []
  for (const [id, a] of alive) {
    const pose = a.pose ?? a.born
    if (!pose || !a.controls?.motor) continue
    const [x, y, z] = pose.at
    const feet = y - a.size[1] / 2
    if (feet > core.feet_at(Math.round(x), Math.round(z)) + 2) continue
    vehicles.push({ id, x: x / 10, y: feet / 10, z: z / 10 })
  }
  for (const [owner, game] of games) {
    const effects = game.run.tick((sim - game.since) / 1000, vehicles)
    game.since = sim
    if (effects.length) parentPort.postMessage({ minigame: { owner, effects } })
  }
}

// Rasterize a four-metre wedge in horizontal runs at the requested heading.
function directorRamp(by: string, command: Extract<DirectorCommand, { kind: 'spawn-ramp' }>) {
  const x = Math.round(command.x * 10), z = Math.round(command.z * 10)
  const y = core.feet_at(x, z), sin = Math.sin(command.yaw), cos = Math.cos(command.yaw)
  const rows: number[] = []
  for (let dz = -24; dz <= 24; dz++) for (let h = 0; h < 10; h++) {
    let start: number | null = null
    for (let dx = -24; dx <= 25; dx++) {
      const along = dx * sin - dz * cos + 20
      const inside = dx <= 24 && along >= h * 4 && along < 40 && Math.abs(dx * cos + dz * sin) < 10
      if (inside && start === null) start = x + dx
      if (!inside && start !== null) { rows.push(start, x + dx, y + h, z + dz, 8); start = null }
    }
  }
  handle({ ask: { by, edit: [1, rows.length / 5, ...rows], box: [x-24,y,z-24,x+25,y+10,z+25], release: [x,y,z] } })
}

function stepLivingCity(now: number) {
  if (!livingCity) return
  syncLivingFolk(now)
  if (livingCity.npcCount === 0 && !cityDispatchDirty) return
  const summary = livingCity.step(now)
  cityDispatchDirty = summary.activeWitnesses.length > 0 || summary.maxHeat > 0
  invalidateCity()
}

/** Resolves an actor id to a live rule actor in `folk`. */
function resolveLivingNpc(actorId: unknown, ruleId: string | null = null): Body | null {
  if (typeof actorId !== 'string' || !actorId) return null
  if (ruleId) {
    const own = folk.get(`${ruleId}/${actorId}`)
    if (own && own.rule && own.rule !== '~') return own
  }
  const direct = folk.get(actorId)
  if (direct && direct.rule && direct.rule !== '~') return direct
  let found: Body | null = null
  for (const p of folk.values()) {
    if (!p.rule || p.rule === '~') continue
    if (p.short === actorId || (p.name && p.name === actorId)) {
      if (found) return null
      found = p
    }
  }
  return found
}

/** Bounded read-only living-city snapshot for sandboxed rules (`world.city`) and `GET /world/city`. */
function citySnapshot(now = Date.now(), full = false) {
  if (!full && !livingCity) {
    return { now, heat: 0, districts: {}, witnesses: [], mood: EMPTY_CITY_MOOD, smartObjects: [], recentEvents: [], directorBrief: EMPTY_CITY_BRIEF }
  }
  if (!full && cityCache && now - cityCache.at < 200) return cityCache.data
  const lc = ensureLivingCity()
  syncLivingFolk(now)
  const summary = lc.directorSummary(now)
  const districts: CityTold['districts'] = {}
  const orderedDistricts = Object.entries(summary.districtHeat)
    .sort((a, b) => (b[1]?.heat ?? 0) - (a[1]?.heat ?? 0) || (b[1]?.recentIncidents ?? 0) - (a[1]?.recentIncidents ?? 0))
    .slice(0, 8)
  for (const [k, v] of orderedDistricts) districts[k] = v
  const smartObjects = summary.madeAffordances.slice(0, 8).map((m) => {
    const meta = thingMeta.get(m.id)
    const obj = lc.smartObjects.getObject(m.id)
    const pos = (obj as SmartObject & { pos?: number[] } | null | undefined)?.pos ?? meta?.at ?? null
    return { ...m, ...(Array.isArray(pos) ? { at: pos.map(Math.round) } : {}) }
  })
  const data = {
    now: summary.now,
    heat: summary.maxHeat,
    districts,
    witnesses: summary.activeWitnesses,
    mood: summary.crowdMood,
    smartObjects,
    recentEvents: summary.recentEvents,
    directorBrief: directorCityBrief(summary),
  }
  cityCache = { at: now, data }
  if (!full) return data
  const dSnap = lc.dispatch.snapshot()
  return {
    ...data,
    npcs: lc.npcCount,
    players: syncedPlayers.size,
    slots: lc.smartObjects.slotCount,
    bolos: dSnap.bolos.slice(0, 16),
    units: dSnap.units.slice(0, 16),
  }
}

/** Executes a 0 ms social exchange / witness interception (`POST /world/social`). */
function handleSocial(req: Of<'social'>) {
  const now = Date.now()
  const p = resolveLivingNpc(req.actorId)
  if (!p) return { status: 404, error: `no actor "${String(req.actorId).slice(0, 32)}" is in the world` }
  const lc = ensureLivingCity()
  syncLivingFolk(now)
  const by = req.by || 'player'
  const res = lc.interactSocial(by, p.by, req.action, {
    now,
    seed: Number.isFinite(req.seed) ? req.seed : 0,
    ...(req.district ? { district: req.district } : {}),
  })
  cityDispatchDirty = true
  invalidateCity()
  if (!req.quiet && res.bark?.text) {
    const words = text(res.bark.text, 200)
    if (words) utter(p, words, now)
  }
  const npc = lc.getNpc(p.by)
  return {
    social: {
      actorId: p.by,
      name: p.name || p.short,
      action: req.action,
      bark: res.bark,
      trust: lc.memory.recall(p.by, by).trust,
      mood: npc?.mood ?? res.bark?.mood ?? 'calm',
      intercepted: res.intercepted,
      interceptResult: res.interceptResult,
      secondaryWitnesses: res.secondaryWitnesses,
      escalateToMind: res.escalateToMind,
      mindContext: res.mindContext,
    },
  }
}

/** How bodies get about: round what is in the way, after or away from someone, and who is near whom (about.ts). */
const getting = about({ folk, footing, kind: (x: number, y: number, z: number) => core.world_kind(x, y, z), tall: TALL, pace: PACE, say: inTheWay, hear: (rule: string | undefined, event: string, e: object) => ruled.happen(event, e, rule), rate: () => 1, core: () => core, clock: simNow } as Parameters<typeof about>[0]) as Getting
// Ten times a second: bodies with somewhere to go take a step by the world's own capped simulation clock, and everyone is told where they are.
let ticks = 0, actorLastSim = worldClockMs
setInterval(() => {
  // Bodies stand still for the moment a core is swapped: the world under their feet is being put together again.
  if (swapping) { actorLastSim = worldClockMs; return }
  const now = Date.now(), sim = simNow()
  const stepDt = Math.min(1, Math.max(0, (sim - actorLastSim) / 1000))
  actorLastSim = sim
  tickGames(sim)
  ticks++
  rests(now)
  if (ticks % 3 === 0) stepLivingCity(now)
  if (ticks % 10 === 0) { blow.sweep(sim); valets.sweep(now) }
  if (driven.step(now)) nudged = true
  driven.watch(now)
  driven.carry(now)
  harm.step(now)
  for (const [by, a] of away) if (now - a.t > AWAY_KEPT * 1000) { away.delete(by); leaveHeld({ by, at: a.at }); body.say() }
  for (const p of folk.values()) {
    if (!p.rule && now - p.last > (p.seat ? SEAT_STAYS : PAGE_STAYS) * 1000) {
      folk.delete(p.by); p.gone = true
      harm.left(p.by, now); hits.left(p.by)
      // A returning page keeps its belongings (AWAY_KEPT), but the wheel is free now.
      // Tell passengers too: the figure fades on its own, the list of riders needs 'gone'.
      const ridden = driven.seatOf(p.by)
      if (p.seat) leaveHeld(p)
      else away.set(p.by, { t: now, at: p.at, look: p.look, ridden, seat: driven.passenger(p.by) ?? 'driver' })
      if (ridden) (driven.rides as (by: string, thing: string, on: boolean, now: number) => unknown)(p.by, ridden, false, now) // (Which seat is only asked of who gets in.)
      tell(p)
      continue
    }
    if (!p.seat) continue
    // A rule's actor where nobody's own ground is (a released world) sleeps where it stands until someone comes near.
    if (p.asleep) continue
    if (p.back && goingBack(p as Returning, now, sim)) continue
    // Elapsed time since the last step: straight, or round what is in its way, or after whoever it follows (about.ts).
    const aimed = turned(p, sim)
    // (Told once more when they have stopped, or a page would carry them on for a moment as they were going.)
    const went = getting.step(p, now, ticks, stepDt) || aimed, halted = p.went && !went
    p.went = went
    if (went) { tell(p); p.told = now
    } else if (halted || now - p.told > 1000) { if (p.stopped!.startsWith('knocked') && p.down <= sim) p.stopped = ''; tell(p); p.told = now }
  }
  // Who has come near whom, and into what: the rules that asked are told.
  getting.nearness()
}, 100)

/** What a body looks like and does with its limbs, as a rule gives it: for a rule's actor, and for someone at a page (rules/bodies.ts). */
function limbs(rule: RuleRef, p: Body, w: Want, now: number, wrong: Wrong) {
  const sim = simNow()
  if (w.look !== undefined) p.look = lookOf(w.look)
  // What it does with its limbs: a move that has a name, or keys of the rule's own; null ends it. And what it is aimed at.
  if (w.move !== undefined) {
    if (w.move === null) p.move = undefined
    else { const move = moveOf(w.move); if (move) p.move = { n: moveNumber(), since: now, simSince: sim, ...(typeof w.move === 'string' ? { name: moveName(w.move)! } : { data: move }), long: lengthOf(move), stays: !!(move.loop || move.hold), aim: p.move?.aim }; else wrong(typeof w.move === 'string' ? `"${w.move.slice(0, 24)}" is not a move with a name: the guide lists them, a clip of the donor pack is one too, or send keys` : 'a move is a name, or {keys: [{t, ...joints}], loop, hold}') }
  }
  // What the move is aimed at: a place, or someone (an id from world.people), who is then followed by it. The body turns to it while the move lasts.
  if (w.aim !== undefined && p.move) {
    const them = typeof w.aim === 'string' ? folk.get(`${rule.id}/${w.aim}`) ?? folk.get(w.aim) : undefined
    if (w.aim === null) { p.move.aim = undefined; p.move.aimAt = undefined }
    else if (them && them !== p) { p.move.aimAt = them.by; p.move.aim = middle(them, sim) }
    else if (Array.isArray(w.aim) && w.aim.length === 3 && w.aim.every((v) => Number.isFinite(v) && Math.abs(v) < 2 ** 30)) { p.move.aim = w.aim.map((v: number) => Math.round(v * 10) / 10) as Vec3; p.move.aimAt = undefined }
    else wrong(typeof w.aim === 'string' ? `aim: nobody called "${w.aim.slice(0, 24)}" has a body here (world.people says who has)` : 'what a move is aimed at is aim: [x, y, z], or the id of someone in world.people, or null')
  }
}

// ── Rules (#264) ─────────────────────────────────────────────────────────
// A rule is text that someone, or a model of theirs, wrote: what the people of a world do, what a game in it is.
// It is kept with the world as the ask that put it there. This process never runs a line of one: each has a
// thread of its own (rules/run.ts), is posted a copy of who is there when something happens that it listens for,
// and posts back what it wants done. Every field of that is checked here, as anything from outside is: a rule
// moves only its own actors, by names, places, paces and looks that this process would take from anyone.
//
// An actor is a body this process moves for a rule, as a seat is a body it moves for someone outside a page:
// everyone sees it as a figure, a walk meets the world's own cells, and it stays while its rule does.
const ACTOR_ID = /^[a-z0-9][a-z0-9-]{0,23}$/, COLOUR = /^#[0-9a-f]{6}$/
/** The most actors a rule may have, the most it may want done in one answer, the most people it is told of. */
const ACTORS_MOST = 64, WANTS_MOST = 64, PEOPLE_MOST = 256
/** The fastest an actor may go, cells a second (a walk is 13), and the most a rule's actors may say a second. */
const PACE_MOST = CAN.pace[1], SAYS_A_SECOND = 8
const pair = (a: unknown): a is Ground | Vec3 => Array.isArray(a) && (a.length === 2 || a.length === 3) && a.every((v) => Number.isFinite(v) && Math.abs(v) < 2 ** 30)
/** Who sees whom (rules/sight.ts): a clear line through the world as it stands, and where each faces. */
const eyes = sight({ folk, kind: (x, y, z) => core.world_kind(x, y, z) })
/** Who is there, as a rule is told it: its own actors by the names it gave them, anyone else by the name the world knows them by. */
function people(id: string) {
  const now = Date.now(), sim = simNow(), out: Record<string, unknown>[] = [], seen = eyes.now(now)
  /** Whom someone sees, by the ids this rule knows them by. */
  const sees = (p: { by: string }) => { const s = seen.get(p.by); return s ? { sees: ([...s].map((by) => folk.get(by)).filter(Boolean) as Body[]).map((q) => (q.rule === id ? q.short : q.by)) } : {} }
  const pages: Body[] = [], seats: Body[] = [], mine: Body[] = [], others: Body[] = []
  for (const p of folk.values()) {
    if (p.rule === '~') continue
    if (!p.rule && !p.seat) pages.push(p)
    else if (!p.rule) seats.push(p)
    else if (p.rule === id) mine.push(p)
    else others.push(p)
  }
  for (const bucket of [pages, seats, mine, others]) {
    for (const p of bucket) {
      if (out.length >= PEOPLE_MOST) return out
      out.push({ id: p.rule === id ? p.short : p.by, name: p.name, kind: p.rule ? 'actor' : p.seat ? 'seat' : 'page', mine: p.rule === id, at: p.at.map(Math.round), yaw: Number(p.yaw.toFixed(2)), walking: !!p.goal, down: p.down > sim, ...sees(p), ...(grasp?.of(p.by) ? { holds: grasp.of(p.by) } : {}), ...(p.rule === id && p.stopped ? { stopped: p.stopped } : {}), ...(p.rule === id && p.follow ? { [p.follow.flee ? 'flees' : 'follows']: folk.get(p.follow.by)?.rule === id ? folk.get(p.follow.by)!.short : p.follow.by } : {}), ...(p.rule === id && p.thinking ? { thinking: true } : {}), ...(p.rule === id && p.can ? { can: { ...p.can } } : {}), ...(p.aloft ? { aloft: true } : {}), ...(p.rule === id && p.was !== undefined ? { was: residentId(p.was) } : {}), ...(p.rule === id && (p.look || p.was !== undefined) ? { look: p.look ?? looksOf(p.was!).look } : {}), ...(p.rule ? {} : { person: true }), ...(p.move && !p.move.over && (p.move.stays || sim - (p.move.simSince ?? p.move.since) < p.move.long * 1000) ? { move: p.move.name ?? 'keys' } : {}) })
    }
  }
  return out
}
/** Whether someone's helper answers for this world's people now: the server says when it changes (mind/door.ts). */
let voiced = false
/** Fine looks written by `bring` so kept cars and karts wear their 2.5 cm looks on every page (#61). */
const FINE_DIR = workerData.fineDir || ''
/** A look in finer cells: a part of a thing, with its cells. */
type Fine = Omit<FineKept, 'kept'> & { cells: Uint16Array }
const fineKeptCache = new WeakMap<Uint16Array, FineKept>()
function keepFine(f: Fine | null | undefined) {
  if (!FINE_DIR || !f?.cells) return null
  const hit = fineKeptCache.get(f.cells)
  if (hit) return hit
  const bytes = Buffer.from(f.cells.buffer, f.cells.byteOffset, f.cells.byteLength)
  const kept = createHash('sha256').update(bytes).digest('hex')
  const path = join(FINE_DIR, `${kept}.gz`)
  if (!existsSync(path)) {
    mkdirSync(FINE_DIR, { recursive: true })
    writeFileSync(`${path}.part`, gzipSync(bytes))
    if (!existsSync(path)) renameSync(`${path}.part`, path)
  }
  const entry = { size: f.size, per: f.per, low: f.low, kept }
  fineKeptCache.set(f.cells, entry)
  return entry
}
/** Pending async `world.thing` brings (released worlds wait for `groundFor` before `handle` spawns the body). */
const bringing = new Map<string, { mid: number[]; yaw: Bring['yaw']; done: Bring['done'] }>()
/** Takes a living thing out of the world, with its record. */
function takeOut(id: string) {
  const a = alive.get(id)
  if (!a) return
  const body = a.body
  alive.delete(id)
  if (body) told(core.living_vanish(body), false, 'kept', [], valeted(id))
  removeMadeThingFromCity(id)
  parentPort.postMessage({ living: { thing: id, body: 0 } })
  parentPort.postMessage({ echo: { by: 'the world', gone: id } })
  nudged = true
}
/** Living things as rules have them (rules/things.ts): told of, and driven. */
const driven = (livingThings as (given: Knowing<ThingsOptions, OwnThings>) => ReturnType<typeof livingThings>)({ alive, folk, reseated: () => harm.cover(), sampled: (p, thing) => mark(p, steppedAt, thing), clock: simNow, rate: () => body.rate, drive: (a, go, turn, rise, jump) => { if (go || turn || rise || jump) rode(a); return core.living_drive(a.body, go, turn, rise, 0, jump ? 1 : 0) }, tell: (p) => tell(p), happen: (event, e) => ruled.happen(event, e), stand: (x, z) => stand(x, z), changed: () => body.say(),
  // A kept thing is brought in as any made thing is: its record and its cells together in one ask of the world's own, so it is in the world's file and every page has it. Then it is turned to face as asked (once `handle` creates it, immediately in the town or after `groundFor` in a released world).
  bring: ({ id, rule, thing, low, yaw, done }) => {
    const rows = keptRows(thing, low), mid = [low[0] + thing.size[0] / 2, low[1] + thing.size[1] / 2 + 2, low[2] + thing.size[2] / 2]
    const fine = ((thing as Bring['thing'] & { fine?: Fine[] }).fine ?? []).map(keepFine).filter(Boolean)
    const controls = { scheme: thing.scheme, motor: thing.motor, seats: thing.seats, size: thing.size, ...(thing.eye ? { eye: thing.eye } : {}), ...(fine.length ? { fine } : {}) }
    bringing.set(id, { mid, yaw, done })
    parentPort.emit('message', { ask: { by: 'the world', edit: [1, rows.length / 5, ...rows], box: [low[0], low[1], low[2], low[0] + thing.size[0], low[1] + thing.size[1], low[2] + thing.size[2]], release: [low[0] - 2, low[1] + 1, low[2]], thing: { id, name: thing.name, wish: '', by: 'the world', at: [Math.round(mid[0]), low[1], Math.round(mid[2])], size: thing.size, facing: 'east', rule, controls } as ThingAsked /* and the rule that brought it, which is not kept */ } })
    if (!bringing.has(id)) return alive.has(id)
    return 'pending'
  },
  place: (a, at, rot) => { core.living_place(a.body, at[0], at[1], at[2], rot[0], rot[1], rot[2], rot[3]); nudged = true },
  hear: (rule, event, e) => ruled.happen(event, e, rule),
  retune: (a, motor) => {
    if (a.body) syncPhysicalIntoDamage(a)
    applyMotorWithDamage(a, motor)
    nudged = true
  },
  take: takeOut })
/** The cars people have the valet bring (rules/valet.ts): one each, never cells of the world. */
const valets = valet({ alive, folk, riders: (id) => driven.ridden(id), seatOf: (by) => driven.seatOf(by), solid: (x, y, z) => solid(x, y, z), take: takeOut, ...workerData.valet,
  pose: (ask, spot) => parked(ask.size, ask.size.map((v) => v / 2), ask.controls.motor, spot),
  raise: ({ by, id, name, size, cells, controls }, spot) => {
    const low = [spot.x - (size[0] >> 1), spot.y + 1, spot.z - (size[2] >> 1)], rows = cells.slice()
    for (let i = 0; i < rows.length; i += 5) { rows[i] += low[0]; rows[i + 1] += low[0]; rows[i + 2] += low[1]; rows[i + 3] += low[2] }
    const rest = parked(size, size.map((v) => v / 2), controls.motor, spot), thing = { id, name, wish: '', by, at: [spot.x, low[1], spot.z], size, facing: 'east', valet: true, controls } as ThingAsked // (`valet` is for whoever hears of it as it comes, and is not kept.)
    let echoed = false
    live(id, { ...controls, rest }, rows, false, name, () => { echoed = true; parentPort.postMessage({ echo: { by, thing, cells: rows, box: [...low, ...low.map((v, a) => v + size[a])] } }) })
    const a = alive.get(id)
    if (!a?.body) { alive.delete(id); if (echoed) parentPort.postMessage({ echo: { by: 'the world', gone: id } }); return false }
    // Its middle of mass is where the core found it, not the box's middle: it is set on its wheels by that.
    const stands = parked(size, a.bornCom.map((v, k) => v + a.bornLow[k] - a.origLow[k]), controls.motor, spot)
    core.living_place(a.body, ...stands.at, ...stands.rot)
    a.pose = stands; a.born = stands; a.controls = { ...a.controls, rest: stands }
    nudged = true
    return true
  } })
/** What someone asks of the valet (serve/valet.ts): a car, or the one they drive mended or put back on its wheels. */
function valetDoes(ask: Of<'valet'>) {
  if (ask.op === 'bring') return valets.bring(ask)
  const a = alive.get(ask.id)
  if (!a?.body || a.controls.scheme !== 'drive' || driven.seatOf(ask.by) !== ask.id || !driven.steers(ask.by, ask.id)) return { error: 'only who drives a car may do that', status: 409 }
  if (ask.op === 'mend') { if (!mend(ask.id, a)) return { error: 'that car cannot be mended', status: 409 } }
  else if (a.pose && 1 - 2 * (a.pose.rot[0] ** 2 + a.pose.rot[2] ** 2) < 0.7) driven.level(ask.id)
  nudged = true
  return { car: ask.id }
}
/**
 * The director (#264): the rule a realm keeps under this id watches how its people play and stirs things up. It
 * works only while the realm's record says it has one (`director`, changed at any time) and someone's model answers
 * for the world. Otherwise it rests: it is told nothing, and what it had put into the world goes. So a realm with
 * its director turned off, or with no helper running, is the realm as its other rules make it, and nothing of it is broken.
 */
const DIRECTOR = 'director'
const directing = () => realmIs?.director === true && voiced
let directed = false
/** Said whenever the record or the voice changes: the director is woken (told 'start', as any rule put back is) or put to rest. */
const direct = () => { const now = directing(); if (now === directed) return; directed = now; if (now) happen('start', { why: 'woken' }, DIRECTOR); else if (ruled.has(DIRECTOR)) drop(DIRECTOR, true) }
const ruled = ruling({ people, residents: townTold, things: (id) => driven.near(id), city: () => citySnapshot(), does: () => [...does.keys()], obey: (rule, wants, event, meta) => { during = event; duringMeta = meta ?? null; try { obey(rule, wants, Date.now()) } finally { during = ''; duringMeta = null } }, voiced: () => voiced, realm: () => (realmIs ? { name: String(realmIs.name ?? ''), about: String(realmIs.about ?? ''), director: realmIs.director === true } : null), still: (id) => id === DIRECTOR && !directing() })
/** Something happened that rules may listen for: `only` names the one rule it is told to, when it is nobody else's to hear. */
const happen = (event: string, e: object, only?: string) => ruled.happen(event, e, only)
/** A rule is taken out, and its actors go with it. `rests`: the rule itself stays, with what it keeps, and only what it put into the world goes. */
function drop(id: string, rests = false) {
  if (!rests) ruled.drop(id)
  if (games.has('rule/' + id)) installGame('rule/' + id, [])
  hand.dropped(id)
  plug.dropped(id)
  getting.dropped(id)
  simNow()
  body.dropped(id)
  driven.dropped(id)
  minds.drop(id)
  builds.dropped(id)
  const ownedObjs = ruleSmartObjects.get(id)
  if (ownedObjs) {
    for (const objId of ownedObjs) removeMadeThingFromCity(objId)
    ruleSmartObjects.delete(id)
  }
  // Its actors go with it; those who were residents go back to their rounds.
  for (const p of [...folk.values()]) if (p.rule === id) { if (p.was !== undefined) release(p); else { folk.delete(p.by); p.gone = true; tell(p) } }
  syncLivingFolk(Date.now())
}
/**
 * What a rule may ask for, by name: `world.<name>(id, fields)` in a rule comes here as `{do: name, id, ...fields}`.
 * Each entry checks its own fields and does it, or says what is wrong (`wrong`) and leaves it. To give rules
 * something new to do, add an entry here (from a file of its own, if it is more than a few lines) and a line to
 * the guide in serve.ts: a rule is told the names with every call, so nothing in the interpreter changes.
 */
const does: Map<string, Does> = miniGameCommands((id, rule) => {
  const owner = 'rule/' + id
  const previous = games.get(owner)?.rules ?? []
  installGame(owner, [...previous.filter((r) => r.kind !== rule.kind), rule])
})
/** What the rule whose answer is being done now was answering: the name of what it heard, or '' when nothing of a rule's is being done. */
let during = '', duringMeta: unknown = null
/**
 * A rule's actor has finished saying something: rules that listen for `spoke` are told, the actor's own rule too
 * (`mine`). It is not `said`: a rule that answers what people say does not hear actors, so nothing that only
 * listens for people can be set talking by another rule's people. And what stops two rules that do listen from
 * answering each other for ever: what an actor says while its rule is answering a `spoke` (`echo`) is heard by
 * everyone near and told to no rule. So talk between rules' actors goes one deep and stops.
 */
function spoke(p: Person, words: string, to: string, echo: boolean | undefined) {
  if (echo || !p.rule || p.rule === '~') return
  const e = { by: p.by, rule: p.rule, id: p.short, name: p.name || 'Someone', text: words, to, at: p.at.map(Math.round) }
  ruled.happen('spoke', { ...e, mine: true }, p.rule)
  ruled.happen('spoke', { ...e, mine: false }, undefined, p.rule)
}
/** A body says words: everyone near hears. Rules are not told here: `spoke` does that, once for a whole answer. */
const utter = (p: Person, words: string, now = Date.now()) => { const v = { n: ++spoken, by: p.by, name: p.name || 'Someone', text: words, at: p.at.map(Math.round), t: now }; voices.push(v); if (voices.length > 400) voices.shift(); parentPort.postMessage({ said: v }) }
/** What this world is called and is about, as the server last said (it keeps the realm's record): for the people of it who are asked to think. */
let realmIs: (Of<'called'> & Pick<RealmKept, 'look'>) | null = null
/** The hour of the day and rain here (#264, #164): the realm's own if set, else 11h and dry. Pages go by the same clock and schedule. */
const HOUR = 11
/** The hour and the rain of the sky everyone is under (serve/sky.ts), where this world has one; else what its record says. */
const hourNow = () => (realmIs?.sky ? skyAt(realmIs.sky, Date.now()).hour : typeof realmIs?.hour === 'number' ? realmIs.hour : typeof realmIs?.look?.hour === 'number' ? realmIs.look.hour : HOUR)
const rainNow = () => (realmIs?.sky ? skyAt(realmIs.sky, Date.now()).rain : typeof realmIs?.look?.rain === 'number' ? realmIs.look.rain : typeof realmIs?.rain === 'number' ? realmIs.rain : 0)
let rainTold = -1
const syncEnv = (c = core) => { rainTold = rainNow(); c.bodies_set_env?.(1, 0, rainTold) }
// A sky's rain comes and goes by itself: the wheels are told as it does.
setInterval(() => { if (realmIs?.sky && Math.abs(rainNow() - rainTold) > 0.02) syncEnv() }, 1000)
const minds = thinking<Actor>({ actor: (rule, id) => { const p = folk.get(`${rule}/${id}`); return p?.rule === rule ? p as Actor : undefined }, say: utter, show: (p) => tell(p), hand: (think) => parentPort.postMessage({ think }), happen, spoke, answering: () => during, realm: () => realmIs })
setInterval(() => minds.tidy(Date.now()), 1000)
/** Makes an actor of the rule's, or changes one. */
does.set('actor', (rule, w: WithNumbers<'pace' | 'keep' | 'reach' | Powers>, now, wrong) => {
  const id = w.id
  if (typeof id !== 'string' || !ACTOR_ID.test(id)) return wrong('an actor has a name of its rule\'s own: lower-case letters, digits and dashes, up to 24')
  const by = `${rule.id}/${id}`
  let p: Body | null | undefined = folk.get(by)
  // Someone outside may have joined under that very name first: they are not the rule's to move.
  if (p && p.rule !== rule.id) { wrong(p.rule === '~' ? `"${id}" was let go and is still walking back to its round: use another name, or wait` : `the name "${id}" is taken by someone who is not this rule's actor`); return }
  // A resident of the town, taken as this rule's own: it stands where it stood.
  if (!p && w.take !== undefined) {
    if (actorsOf(rule.id) >= ACTORS_MOST) { wrong(`a rule may have ${ACTORS_MOST} actors`); return }
    if (!(p = take(rule, id, w.take, now, wrong))) return
  }
  if (w.at !== undefined || !p) {
    if (!pair(w.at)) { wrong(p ? `actor "${id}": where to put it is at: [x, z]` : `actor "${id}" is not in the world yet: it needs a place, at: [x, z]`); return }
    // Where it was asked for, or a step to one side if someone stands there: nobody is put inside anybody.
    const [x, z] = getting.room(Math.round(w.at[0]), Math.round(w.at[w.at.length - 1]), p, (x: number, z: number) => stand(x, z) !== null) as Ground, feet = stand(x, z)
    if (feet === null) { wrong(`there is no room for actor "${id}" to stand at ${x}, ${z}`); return }
    if (!p) {
      let mine = 0
      for (const o of folk.values()) if (o.rule === rule.id) mine++
      if (mine >= ACTORS_MOST) { wrong(`a rule may have ${ACTORS_MOST} actors`); return }
      p = { by, short: id, rule: rule.id, name: id, seat: true, at: [x, feet, z], yaw: Math.PI, goal: null, stopped: '', down: 0, flinch: 0, last: now, told: 0 }
      folk.set(by, p)
    } else { p.at = [x, feet, z]; p.goal = null; p.path = undefined; p.stopped = ''; p.leap = p.scales = p.falls = p.frame = undefined; p.aloft = false }
  }
  // A name is shown over the head; null (or nothing) is no name shown, as a resident has none.
  if (w.name !== undefined) p.name = w.name === null ? '' : text(w.name, 24)
  if (w.pace !== undefined) { if (Number.isFinite(w.pace)) p.pace = Math.max(0, Math.min(PACE_MOST, w.pace)); else if (w.pace === null) p.pace = undefined; else wrong('a pace is a number of cells a second') }
  // What else its body can do, by the names and ranges a person's has (rules/bodies.ts): about.ts moves it by them.
  for (const k of ['jump', 'climb', 'fly', 'fall'] as const) {
    if (w[k] === undefined) continue
    if (w[k] === null) { if (p.can) { delete p.can[k]; if (!Object.keys(p.can).length) p.can = undefined } }
    else if (Number.isFinite(w[k])) (p.can ??= {})[k] = Math.max(CAN[k][0], Math.min(CAN[k][1], w[k]))
    else wrong(`${k} is a number, or null to put it back`)
    p.path = undefined; p.noWay = undefined
  }
  if (w.to !== undefined) {
    p.follow = undefined
    if (w.to === null) { p.goal = null; p.path = undefined }
    else if (pair(w.to)) { p.goal = [w.to[0], w.to[w.to.length - 1]]; p.goalY = w.to.length === 3 ? w.to[1] : undefined; p.noWay = undefined; p.stopped = ''; if (p.pathTo && Math.hypot(p.goal[0] - p.pathTo[0], p.goal[1] - p.pathTo[1]) > 8) p.path = undefined } else wrong('where to go is to: [x, z] (or [x, y, z] for one that flies), or null to stop')
  }
  // After someone, or away from them, until told otherwise: whoever world.people names (this rule's own actors by the names it gave them).
  for (const flee of [false, true]) {
    const who = flee ? w.flee : w.follow
    if (who === undefined) continue
    if (who === null) { if (p.follow && p.follow.flee === flee) { p.follow = undefined; p.goal = null; p.path = undefined } continue }
    const them = typeof who === 'string' ? folk.get(`${rule.id}/${who}`) ?? folk.get(who) : undefined
    if (!them || them === p) { wrong(`${flee ? 'flee' : 'follow'}: nobody called "${String(who).slice(0, 24)}" has a body here (world.people says who has)`); continue }
    p.follow = { by: them.by, flee, keep: Number.isFinite(w.keep) ? Math.max(4, Math.min(2000, w.keep!)) : flee ? 150 : 15 }
    p.path = undefined; p.stopped = ''
  }
  if (w.keep !== undefined && p.follow && Number.isFinite(w.keep)) p.follow.keep = Math.max(4, Math.min(2000, w.keep))
  // How near a person must come for the rule to hear of it (`near`); 0 or null: it does not.
  if (w.reach !== undefined) p.reach = Number.isFinite(w.reach) && w.reach > 0 ? Math.min(REACH_MOST, w.reach) : undefined
  if (w.face !== undefined) { if (pair(w.face)) { const dx = w.face[0] - p.at[0], dz = w.face[w.face.length - 1] - p.at[2]; if (dx || dz) p.yaw = Math.atan2(dx, -dz) } else wrong('what to face is face: [x, z]') }
  limbs(rule, p, w, now, wrong)
  if (w.say !== undefined) {
    const words = text(w.say, 200)
    if (now - rule.since > 1000) { rule.since = now; rule.says = 0 }
    // What an actor says is heard by everyone near, and told to rules as `spoke`, never as `said` (see `spoke`).
    if (words && ++rule.says <= SAYS_A_SECOND) { utter(p, words, now); spoke(p, words, '', during === 'spoke') }
  }
  tell(p); p.told = now
})
// `world.gone(id)`, an actor of the rule's leaving, is a plugin (plugins/gone): the first of these moved into that form.
/** An actor is asked to think (mind/think.ts): what a model on someone's own machine makes of it comes back to the rule as `thought`. */
does.set('think', (rule: Asker, w: ThinkWords, now, wrong) => minds.ask(rule, w, now, wrong))
/** A model reads what someone said for the notes a rule wants (mind/think.ts): nobody answers; the rule hears `read`. */
does.set('read', (rule: Asker, w: ReadWords, now, wrong) => minds.read(rule, w, now, wrong))
// What a realm puts in a person's hands (rules/hands.ts): things to do, and what the aim of one who does one met.
const hand = hands({ folk, tall: TALL, look, text, tell: (m) => parentPort.postMessage(m as FromWorld), hear: (rule, event, e) => ruled.happen(event, e, rule), using: (by) => grasp!.of(by) , clock: simNow })
// Holding a thing (rules/holding.ts): picked up its cells leave the world, put down they go back where it is said.
grasp = holding({ folk, kind: (x, y, z) => core.world_kind(x, y, z), hear: (event, e) => happen(event, e), seen: (p) => tell(p), want: (m) => parentPort.postMessage({ want: m } as FromWorld) })
does.set('give', grasp.give)
does.set('take', grasp.take)
/** An ask the world's process made itself (what someone who left held is put down): done as any ask is, and told. Returns why not, or ''. */
const lay = (ask: PutAsk & Pick<WorldAsk, 'put' | 'edit' | 'release'>) => {
  if (!ask) return ''
  const why = grasp!.put(ask)
  if (why) return why
  edit(ask.edit!) // (`put` has made the ask whole: its edit, its box and where to let go.)
  const n = core.bodies_release(ask.release![0], ask.release![1], ask.release![2], 0)
  parentPort.postMessage({ echo: ask as WorldAsk })
  told(n, true, 'kept')
  nudged = true
  return ''
}
/** Puts down what a departing seat or expired page held (searching nearby clear room); if nowhere fits, clears their hand and tells the world the thing is gone so it is never stranded out of the world. */
const leaveHeld = (p: Pick<Person, 'by' | 'at'>) => {
  const ask = grasp!.left(p as Person) // (It reads who, and where they stand: all that is kept of a page that has gone.)
  if (!ask) return
  if (!lay(ask)) return
  const dropped = grasp!.drop(p.by)
  if (dropped) parentPort.postMessage({ echo: { by: 'the world', gone: dropped.thing } })
}
// What a person's body can do, and how fast the world goes (rules/bodies.ts).
const body = bodies({ folk, tell: (m) => parentPort.postMessage(m as FromWorld), limbs, shown: tell, seated: () => driven.seated(), kept: (by) => away.has(by) })
does.set('person', body.person)
// Blows (rules/blows.ts): everyone's ghost in the core, what a rule hears of what meets them, and throwing, pushing and putting down.
// Thrown, what a hand held is a body of its own cells: in the air its record says nobody can hold it (THROWN), and where it comes to rest it is the made thing again (rules/holding.ts `letGo`, rules/blows.ts `rested`).
const THROWN = '(thrown)'
/** Who hit whom (#2447, rules/hits.ts): a page says it, and this decides it. */
const hits = hitting({
  folk, solid: (x, y, z) => core.world_solid(x, y, z) !== 0, honest: (by) => places.honest(by, performance.now()),
  may: (a, b, now) => harm.may(a, b, now), strikes: (a, b, now) => harm.strikes(a, b, now), lies: (p) => p.down > simNow() || ((p.act?.f ?? 0) & DOWN) !== 0,
  woke: (by, now, downed) => harm.woke(by, now, downed),
  hurt: (whom, cost, by, way) => { const p = folk.get(whom), from = folk.get(by)!.at, now = Date.now(); parentPort.postMessage({ blow: { by: whom, hit: { damage: { kind: 'weapon', speed: speedFor(cost) }, from: { x: from[0], z: from[2] } } } }); if (!(now - (p!.struck?.t as number) < 400)) blow.reel(p!, [way[0], 0, way[2]], now) },
})
/** Whose doing it is when a player is hurt, and whether it reaches them (#2447, rules/harm.ts): passive mode. */
const harm = harms({ core: () => core, folk, alive, driver: (id) => driven.driver(id), ghostOf: (by) => blow.ghostOf(by), tell, ruled: (id) => driven.ruled(id), home: (by) => places.excused(by, performance.now()) })
const blow = (blows as (given: Knowing<BlowsOptions, OwnBlows>) => ReturnType<typeof blows>)({ harm, core: () => core, clock: simNow, folk, tell, post: (m) => { if (m.blow) hits.struck((m.blow as { by: string }).by, Date.now()); parentPort.postMessage(m as FromWorld) }, told: (n) => { told(n, false); nudged = true }, happen: (event, e) => ruled.happen(event, e), hear: (rule, event, e) => ruled.happen(event, e, rule), thing: (bodyId) => { for (const [id, a] of alive) if (a.body === bodyId) return id }, bodyOf: (id) => alive.get(id)?.body,
  blast: (at, radius, spark) => {
    rouse(at, radius)
    const torn = witness([0, ...at, radius, 0], 'loose')
    const n = core.bodies_blast(at[0], at[1], at[2], radius, -1, spark ? 1 : 0)
    const blastEcho: WorldAsk = { by: 'the world', blast: at, radius, spark }
    if (zones) blastEcho.restated = true
    parentPort.postMessage({ echo: blastEcho })
    shock(at, radius, null, false)
    told(n, true, 'loose', torn)
    nudged = true
  },
  ignite: (at, radius) => { core.bodies_ignite(at[0], at[1], at[2], radius); told(core.bodies_flush ? core.bodies_flush() : core.bodies_advance(0), false); nudged = true },
  peek: (by) => { const h = grasp?.peek(by); if (!h) return null; const g = grid(h.rows, false); return g ? { ...g, thing: h.thing, called: h.called } : { thing: h.thing, called: h.called } },
  letGo: (by) => { const h = grasp?.letGo(by); if (!h) return null; const g = grid(h.rows, false); parentPort.postMessage({ echo: { by, thing: { id: h.thing, held: THROWN } } }); return g ? { ...g, thing: h.thing, called: h.called } : { thing: h.thing, called: h.called } },
  // Come to rest, a thrown thing is the made thing again where it lies (its record says where, and its cells are those rows): it can be picked up again. Broken, or never come to rest, its record goes.
  rested: (id, by, rows) => { const box = boxOf(rows); witness([1, rows.length / 5].concat(Array.from(rows)), 'kept'); parentPort.postMessage({ echo: { by: by ?? 'the world', put: id, at: [(box[0] + box[3]) >> 1, box[1], (box[2] + box[5]) >> 1], edit: [1, rows.length / 5, ...rows], box, thing: { id, held: null, at: [(box[0] + box[3]) >> 1, box[1], (box[2] + box[5]) >> 1] } } }) },
  lost: (id, by) => parentPort.postMessage({ echo: { by: by ?? 'the world', gone: id } }) })
does.set('throw', blow.throw)
does.set('push', blow.push)
does.set('down', blow.down)
does.set('blast', blow.blast)
does.set('ignite', blow.ignite)
does.set('clock', (rule, w, now, wrong) => { simNow(); body.clock(rule, w, now, wrong) })
does.set('drive', driven.drive)
does.set('seat', driven.seat)
does.set('thing', driven.thing)
does.set('line', driven.line)
does.set('offer', hand.offer)
/** A place the rule marks: it hears `near` when a person comes into it or goes out. */
does.set('mark', getting.mark)
does.set('show', hand.show)
/** Emits a bounded acoustic/visual stimulus into the living-city coordinator (#164). */
does.set('stimulus', (rule, w: WithNumbers<'radius' | 'loudness' | 'severity' | 'threat' | 'decayMs'>, now, wrong) => {
  const kind = typeof w.kind === 'string' ? w.kind.trim().toLowerCase() : typeof w.id === 'string' ? w.id.trim().toLowerCase() : ''
  if (!STIMULUS_SET.has(kind)) return wrong(`stimulus kind must be one of: ${STIMULUS_KINDS.join(', ')}`)
  const rawAt = w.at ?? w.pos
  if (!pair(rawAt)) return wrong('stimulus needs a place: at: [x, z] or [x, y, z]')
  if (now - (rule.stimSince ?? 0) >= 1000) { rule.stimSince = now; rule.stims = 0 }
  if (++rule.stims! > STIMULI_A_SECOND) return wrong(`a rule may emit at most ${STIMULI_A_SECOND} stimuli a second`)
  const x = Math.round(rawAt[0]), z = Math.round(rawAt[rawAt.length - 1])
  const y = rawAt.length === 3 ? Math.round(rawAt[1]) : (stand(x, z) ?? core.ground_at(x, z) + 1)
  const opts: Parameters<typeof emitWorldStimulus>[2] = { now }
  if (w.radius !== undefined) {
    if (!Number.isFinite(w.radius) || w.radius < 1 || w.radius > 1200) return wrong('stimulus radius must be 1 to 1200 cells')
    opts.radius = w.radius
  }
  if (w.loudness !== undefined) {
    if (!Number.isFinite(w.loudness) || w.loudness < 0 || w.loudness > 1) return wrong('stimulus loudness must be 0 to 1')
    opts.loudness = w.loudness
  }
  if (w.severity !== undefined) {
    if (!Number.isFinite(w.severity) || w.severity < 1 || w.severity > 5) return wrong('stimulus severity must be 1 to 5')
    opts.severity = Math.round(w.severity)
  }
  if (w.threat !== undefined) {
    if (!Number.isFinite(w.threat) || w.threat < 0 || w.threat > 1) return wrong('stimulus threat must be 0 to 1')
    opts.threat = w.threat
  }
  if (w.decayMs !== undefined) {
    if (!Number.isFinite(w.decayMs) || w.decayMs < 500 || w.decayMs > 30_000) return wrong('stimulus decayMs must be 500 to 30000')
    opts.decayMs = w.decayMs
  }
  if (w.reportable !== undefined) opts.reportable = Boolean(w.reportable)
  if (typeof w.district === 'string') opts.district = text(w.district, 48)
  const rawActor = w.suspectId ?? w.actorId
  if (typeof rawActor === 'string' && rawActor) {
    const resolved = folk.get(`${rule.id}/${rawActor}`) ?? folk.get(rawActor)
    opts.actorId = resolved ? resolved.by : text(rawActor, 48)
    opts.suspectId = opts.actorId
  }
  emitWorldStimulus(kind as StimulusKind, [x, y, z], opts) // (It is in STIMULUS_SET.)
})
/** Runs a bounded 0 ms social exchange or witness interception on an actor (#164). */
does.set('social', (rule, w: WithNumbers<'seed'>, now, wrong) => {
  const rawId = w.id ?? w.actorId
  const action = typeof w.action === 'string' ? w.action.trim().toLowerCase() : ''
  if (!SOCIAL_ACTIONS.has(action)) return wrong(`social action must be one of: ${[...SOCIAL_ACTIONS].join(', ')}`)
  if (now - (rule.socSince ?? 0) >= 1000) { rule.socSince = now; rule.socs = 0 }
  if (++rule.socs! > SOCIALS_A_SECOND) return wrong(`a rule may run at most ${SOCIALS_A_SECOND} social actions a second`)
  const p = resolveLivingNpc(rawId, rule.id)
  if (!p) return wrong(`social: no actor "${String(rawId ?? '').slice(0, 24)}" is in the world`)
  const rawBy = w.by ?? w.from
  const speaker = typeof rawBy === 'string' && rawBy ? (folk.get(rawBy)?.by ?? folk.get(`${rule.id}/${rawBy}`)?.by ?? text(rawBy, 24)) : rule.id
  const lc = ensureLivingCity()
  syncLivingFolk(now)
  const res = lc.interactSocial(speaker || rule.id, p.by, action, {
    now,
    seed: Number.isFinite(w.seed) ? w.seed : 0,
    ...(typeof w.district === 'string' && w.district ? { district: text(w.district, 48) } : {}),
  })
  cityDispatchDirty = true
  invalidateCity()
  if (w.quiet !== true && res.bark?.text) {
    const words = text(res.bark.text, 200)
    if (now - rule.since > 1000) { rule.since = now; rule.says = 0 }
    if (words && ++rule.says <= SAYS_A_SECOND) utter(p, words, now)
  }
})
/** Registers or unregisters a rule-owned Smart Object in `livingCity` (#164). */
does.set('smartObject', (rule, w, now, wrong) => {
  const rawId = w.id
  if (typeof rawId !== 'string' || !SMART_OBJ_ID.test(rawId)) return wrong('smartObject id must be lower-case letters, digits, dashes or underscores, up to 32')
  const key = `rule:${rule.id}:${rawId}`
  let owned = ruleSmartObjects.get(rule.id)
  if (w.remove === true || w.at === null) {
    if (owned) owned.delete(key)
    removeMadeThingFromCity(key)
    return
  }
  const rawAt = w.at ?? w.pos
  if (!pair(rawAt)) return wrong('smartObject needs a place: at: [x, z] or [x, y, z]')
  if (!owned) { owned = new Set(); ruleSmartObjects.set(rule.id, owned) }
  if (!owned.has(key) && owned.size >= SMART_OBJECTS_PER_RULE) return wrong(`a rule may register at most ${SMART_OBJECTS_PER_RULE} smart objects`)
  const x = Math.round(rawAt[0]), z = Math.round(rawAt[rawAt.length - 1])
  const y = rawAt.length === 3 ? Math.round(rawAt[1]) : (stand(x, z) ?? core.ground_at(x, z) + 1)
  let size = [12, 10, 12]
  if (w.size !== undefined) {
    if (!Array.isArray(w.size) || w.size.length !== 3 || !w.size.every((v) => Number.isFinite(v) && v >= 1 && v <= 64)) return wrong('smartObject size must be [w, h, d] between 1 and 64')
    size = w.size.map(Math.round)
  }
  const facing = typeof w.facing === 'string' && CITY_FACINGS.includes(w.facing) ? w.facing : 'south'
  const name = text(typeof w.name === 'string' ? w.name : rawId, 60) || rawId
  const lc = ensureLivingCity()
  syncLivingFolk(now)
  lc.registerMadeThing({
    id: key,
    name,
    at: [x, y, z],
    size,
    facing,
    by: rule.id,
    affordances: w.affordances ?? undefined,
    ...(typeof w.district === 'string' && w.district ? { district: text(w.district, 48) } : {}),
    now,
  })
  owned.add(key)
  invalidateCity()
})
// What a realm sounds like, `world.sound`, is a plugin (plugins/sound), as its music is (plugins/music).
// Engine plugins (plugins.ts, the WORKSHOP lane): more that a rule can hear and do, each a folder under plugins/,
// loaded when the world starts and swapped while it runs. Rules wait for a load that is under way: a rule is told
// what it may do with every call, and one started again must find what it used.
// What rules have built (rules/built.ts, the BUILD lane): cells a rule put into the world, and what each replaced, so that they can be taken out again. Its edits are done as an ask's are: echoed, put into the core, and what they left unheld let fall.
const builds = built({ core: () => core, folk, lives: () => livesNow().map((l) => l.at), footing, stand, tell, busy: () => !!swapping, apply: (echo: Parameters<BuiltWorld['apply']>[0]) => { parentPort.postMessage({ echo }); edit(echo.edit) }, settle: (at) => { told(at ? core.bodies_release(at[0], at[1], at[2], 0) : 0, true, 'kept'); nudged = true } })
const plug = plugger({ does, dir: workerData.plugins, post: (m: FromWorld) => parentPort.postMessage(m), doors: { builds, core: () => core, folk, living: (id: string) => { const a = alive.get(id); return (a?.pose ?? a?.born)?.at ?? null }, hasRule: (id: string) => ruled.has(id), during: () => during, duringMeta: () => duringMeta, lookRange: LOOK, text, tell, release, look, stand, tall: TALL, happen: (event: string, e: object) => ruled.happen(event, e), hear: (rule: string | undefined, event: string, e: object, meta?: unknown) => ruled.happen(event, e, rule, undefined, meta) } })
let plugging = Promise.resolve()
/** What a rule wants done, a thing at a time. What is not as it should be is left out and said (`error`): the rest is done. */
function obey(rule: Counted, wants: unknown[], now: number) {
  // What is refused is said to whoever asks how the rule is doing (`error`, and the few before it), and to the rule
  // itself on its next call ('refused'). It used to be said to nobody the rule could hear: a rule that asked for a
  // reading with one choice too many waited for an answer that was never coming, every time (a realm's powers by
  // asking, November 14). `still` is true where what was asked before still stands (an actor still thinking):
  // then nothing is answered as failed, because the answer is on its way.
  const refused: { do: string; id?: string; why: string }[] = []
  let doing: Want | null = null
  const wrong: Refuses = (what, still) => {
    rule.error = what
    const id = typeof doing?.id === 'string' ? doing.id.slice(0, 24) : undefined
    if (refused.length < REFUSED_MOST) refused.push({ do: String(doing?.do ?? '').slice(0, 24), ...(id !== undefined ? { id } : {}), why: String(what).slice(0, 200) })
    // An ask whose answer comes later as an event is answered at once, as failed: the rule hears it where it listens.
    const by = still === true || id === undefined ? undefined : ANSWERED_BY.get(doing!.do as string) // (An ask with an id.)
    if (by && mayHear(rule, now)) ruled.happen(by, { id, failed: String(what).slice(0, 200), refused: true }, rule.id)
  }
  if (wants.length > WANTS_MOST) wrong(`a rule may want ${WANTS_MOST} things done in one answer: the rest were left`)
  for (const w of wants.slice(0, WANTS_MOST) as Want[]) { // (Anything may be among them: what is no object has no `do`, and is refused.)
    const fn = w && typeof w === 'object' ? does.get(w.do as string) : undefined
    doing = w
    if (!fn) { wrong(`"${String(w?.do).slice(0, 24)}" is not something a rule can do here: ${[...does.keys()].join(', ')} are`); continue }
    // Whatever one of these does with what a rule sent, it is not thrown into the world's process.
    try { fn(rule, w, now, wrong) } catch (e) { wrong(`${w.do} failed: ${String((e as Error | null)?.message ?? e).slice(0, 120)}`) }
  }
  // One deep: what a rule gets wrong while it answers 'refused' is not told to it again.
  if (refused.length && during !== 'refused' && mayHear(rule, now)) ruled.happen('refused', { what: refused }, rule.id)
}
/** The most refusals of one answer a rule is told of, and how often a second a rule is told of any: one that asks again each time it is refused goes round only so fast. */
const REFUSED_MOST = 8, REFUSALS_A_SECOND = 4
/** What answers an ask when its answer comes later, by what was asked: a refused one is answered at once, with failed. */
const ANSWERED_BY = new Map([['think', 'thought'], ['read', 'read']])
/** Whether a rule may be told of one more refusal now. */
const mayHear = (rule: Counted, now: number) => { if (now - (rule.refusals?.since ?? 0) >= 1000) rule.refusals = { since: now, count: 0 }; return ++rule.refusals!.count <= REFUSALS_A_SECOND }
/** Under this name, beside the rules' own (no rule's id has a ~ in it): what the world's people remember of talk (mind/think.ts). */
const TALKED = '~talk'
// What is to be kept of the rules over a restart: said to the server when it has changed, every two seconds at most.
let keptLast = ''
setInterval(() => { const actors = actorsKept(), out: Record<string, unknown> = {}; for (const [id, keep] of ruled.keeps()) out[id] = { keep, actors: actors[id] ?? [], marks: getting.kept(id) }; const talk = minds.kept(); if (Object.keys(talk).length) out[TALKED] = talk; const json = JSON.stringify(out); if (json !== keptLast) { keptLast = json; parentPort.postMessage({ kept: json }) } }, 2000)
/** How many actors a rule has. */
const actorsOf = (id: string) => { let n = 0; for (const p of folk.values()) if (p.rule === id) n++; return n }
// Twice a second, while anyone is there to see: a world with nobody in it asks nothing of its rules.
let ruleTickLastSim = worldClockMs
setInterval(() => {
  if (swapping) { ruleTickLastSim = worldClockMs; return }
  const sim = simNow()
  const dt = Math.min(2, Math.max(0, (sim - ruleTickLastSim) / 1000))
  ruleTickLastSim = sim
  for (const p of folk.values()) if (!p.rule) return happen('tick', { dt: Number(dt.toFixed(3)) })
}, 500)

let nudged = false
/** The first thing down each column of a rectangle of the ground, looked for from a height: how high it is (or null) and what it is. One question in place of a look a column. */
function tops([x0, z0, x1, z1]: number[], from: number) {
  const high: (number | null)[] = [], kinds: number[] = []
  // A living thing's cells are not in the world while it lives: where its body is now stands in for them (#220), so
  // that what is made is not stood inside a car, which would break it as soon as it woke.
  const bodies = livesNow().filter(({ at, reach }) => at[0] + reach >= x0 && at[0] - reach <= x1 && at[2] + reach >= z0 && at[2] - reach <= z1)
  for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) {
    let y = from, kind = 0
    // No further down than a tall thing and a slope under it: asked from far above, a column is not looked down for ever.
    for (; y > from - 400 && !(kind = core.world_kind(x, y, z)); y--);
    for (const b of bodies) if (b.over(x + 0.5, z + 0.5) && b.top > (kind ? y : -Infinity)) { y = Math.min(Math.floor(b.top), from); kind = LIVING_KIND }
    high.push(kind ? y : null); kinds.push(kind)
  }
  return { high, kinds }
}
/** What a column a living thing stands over is said to be by `tops`: a solid kind, not water. */
const LIVING_KIND = 1
/**
 * Where each living thing is now: its middle (`at`), how far its box reaches from it across the ground (`reach`),
 * half its width (`wide`), its height (`tall`), its top, and `over(x, z)`: whether a column is under its box as it is turned now, with a cell to spare round it.
 */
function livesNow() {
  return [...alive.values()].filter((a) => (a.pose ?? a.born) && a.size).map(({ pose, born, size }) => {
    const { at, rot: [qx, qy, qz, qw] } = pose ?? born
    // The body's own x and z axes, as it is turned now (a quaternion's first and third columns), on the ground.
    const ax = [1 - 2 * (qy * qy + qz * qz), 2 * (qx * qz - qw * qy)], az = [2 * (qx * qz + qw * qy), 1 - 2 * (qx * qx + qy * qy)]
    const hx = size[0] / 2 + 1, hz = size[2] / 2 + 1
    return { at, reach: Math.hypot(hx, hz), wide: Math.round(Math.min(hx, hz)) - 1, tall: size[1], top: at[1] + Math.max(...size) / 2, over: (x: number, z: number) => { const dx = x - at[0], dz = z - at[2]; return Math.abs(dx * ax[0] + dz * ax[1]) <= hx && Math.abs(dx * az[0] + dz * az[1]) <= hz } }
  })
}
function handle(said: Said): Said[] | Controls | void {
  // Which of them is there is told by its key. An ask is what is left once every other has been done and returned from, so it is
  // said to be there: TypeScript does not follow that through so many names.
  const { ask, replay, at, look: line, id, seat: asks, here, rows, revive, drive, passive, nudge, tops: area, rule, rules: how, act, kept, pick, plugins, thought, swap, swapped, voiced: answers, called, talked, settle, city, social, made, anchors, mends: ofMends } = said as Omit<Said, 'ask'> & { ask: WorldAsk }
  if (city) return parentPort.postMessage({ id, city: citySnapshot(Date.now(), true) })
  if (anchors) return parentPort.postMessage({ id, ...anchored(anchors) })
  if (ofMends) { const stands = mends!.said(ofMends as Parameters<NonNullable<typeof mends>['said']>[0]); if (stands) parentPort.postMessage({ id, mends: stands }); return }
  if (social) return parentPort.postMessage({ id, ...handleSocial(social) })
  if (made) return syncMadeThingToCity(made, { emit: false, now: Date.now() })
  // A thing a world started again finds still held by nobody: put down where it was taken from.
  if (settle) {
    const down = grasp!.settle(settle.id, settle.rows, settle.at, settle.grain!) // (None is as good as 1 to it.)
    if (down) { parentPort.postMessage({ echo: down as WorldAsk }); edit(down.edit); nudged = true }
    else parentPort.postMessage({ echo: { by: 'the world', gone: settle.id } })
    return
  }
  // What the world's people remembered of talk when it last stopped.
  if (talked !== undefined) return minds.back(talked)
  if (called !== undefined) { realmIs = called && typeof called === 'object' ? called : null; town.at = 0; syncEnv(); direct(); return }
  // Whether a model answers for this world's people now: said at once, whatever else waits.
  if (answers !== undefined) { voiced = answers === true; direct(); return }
  // The core swapped for another build (#264, the workshop): a new module of the same file is started, and from then
  // everything said to this process waits its turn (the server sends the world's edits again, as when a world
  // starts, and then `swapped`). What is in the old core and in no file is lost with it: bodies in the air, fire,
  // water on the move. Living things get up where they last slept (the server sends `revive`). People, actors, rules
  // and what they keep are this process's own and are untouched.
  if (swap) {
    // One at a time: a second asked for while one is under way is answered as not done.
    if (swapping) return parentPort.postMessage({ id, ready: { error: 'a swap is already under way' } })
    const began = performance.now()
    // From this line the old core is not stepped (the clocks below look at `swapping`), so it logs nothing more:
    // what it had logged is on its way to the server ahead of the answer to this, and is in what the server sends back.
    swapping = { held: [], began, fire: fireSeen }
    // Flush any unsaved physical or throttled vehicle damage before clearing `alive` for core hot-swap (#1151).
    for (const [id, a] of alive) if (syncPhysicalIntoDamage(a) || a.damagePending) commitDamage(id, a)
    // Keep the old core, its live bodies and its tile pins until preparation
    // succeeds. The server sends no replay or "swapped" after a refusal.
    void (async () => {
      let next: CoreExports | undefined
      try {
        // The server sends the exact bytes it hashed. Standalone workers can
        // also accept a file path. All three instances use the same read.
        const bytes = typeof swap === 'string' ? await readFile(swap) : swap
        const { instance } = await WebAssembly.instantiate(bytes, {})
        next = instance.exports as unknown as CoreExports // what core.wasm exports, as above
        next.fine_cells(1)
        syncEnv(next)
        if (GROUND) {
          await prepare(next, { roadMarks: GROUND.marks as Uint8Array })
          await preloadGround(next, owners(Date.now(), next))
        }
        if (zones) seen = await witnesses(bytes)
      } catch (e) {
        if (GROUND && next) dropped(next)
        const held = swapping.held
        swapping = null
        parentPort.postMessage({ id, ready: { error: String((e as Error | null)?.message ?? e).slice(0, 200) || 'core preparation failed' } })
        for (const m of held) hear(m)
        return
      }
      if (GROUND) dropped(core)
      alive.clear()
      core = next
      swapping.ms = performance.now() - began
      parentPort.postMessage({ id, ready: { error: '' } })
    })().catch(fail)
    return
  }
  // While the swap is under way: the world's own history is taken as it comes (the server sends it once the new
  // core is ready), and everything else waits for it to be whole, to be done in the order it came.
  if (swapping && !replay && !revive && !swapped) { swapping.held.push(said); return }
  if (swapped) {
    const was = swapping
    swapping = null
    // Fire is carried across as far as the old core said where it was: those cells are lit again, and it spreads from them.
    let lit = 0
    if (was?.fire && !was.error) for (let f = 0; f + 2 < was.fire.length && lit < 256; f += 3, lit++) core.bodies_ignite(Math.floor(was.fire[f]), Math.floor(was.fire[f + 1]), Math.floor(was.fire[f + 2]), 1)
    nudged = true
    harm.recored()
    blow.recored()
    harm.cover()
    plug.recored()
    parentPort.postMessage({ id, swapped: { instantiate: Number((was?.ms ?? 0).toFixed(1)), ms: Number((performance.now() - (was?.began ?? performance.now())).toFixed(1)), held: was?.held.length ?? 0, relit: lit, error: was?.error ?? '' } })
    // What was said meanwhile is done now, in the order it came, before anything said since (`step`).
    return was?.held ?? []
  }
  if (said.flushDamage) {
    stopped = true
    clearInterval(tickTimer)
    for (const [vid, a] of alive) if (syncPhysicalIntoDamage(a) || a.damagePending) commitDamage(vid, a)
    if (id !== undefined) parentPort.postMessage({ id, flushed: true })
    return
  }
  if (said.grounds) return parentPort.postMessage({ id, held: groundHeld() })
  if (plugins) { plugging = plugging.then(() => plug.load(plugins)).then((plugged) => parentPort.postMessage({ id, plugged }), (e) => parentPort.postMessage({ id, plugged: [], error: String(e) })); return }
  // What a helper answered for an actor that was asked to think.
  if (thought) return minds.answer(thought)
  if (pick) return parentPort.postMessage({ id, error: hand.pick(pick) })
  // Someone did something a rule offers: the rule hears it, with what their aim met.
  if (act) return parentPort.postMessage({ id, error: hand.act(act) })
  // How the rules are doing; and a rule the world had when it last stopped, put in again as it starts.
  if (how) return parentPort.postMessage({ id, rules: ruled.doing(actorsOf) })
  if (rule) return void plugging.then(() => { actorsBack(rule.id, kept?.actors, Date.now()); getting.back(rule.id, kept?.marks); ruled.put(rule, 'restart', kept?.keep && typeof kept.keep === 'object' && !Array.isArray(kept.keep) ? kept.keep : undefined) })
  if (area) return parentPort.postMessage({ id, ...tops(area.box, area.from) })
  if (said.valet) return reply({ id, ...valetDoes(said.valet) })
  // What a living thing's rider asks of it: never kept, and nothing if it is not there.
  if (drive?.on !== undefined) {
    // A real exit (including the door closing) cancels the place saved over a brief silence.
    if (!drive.on && away.get(drive.by)?.ridden === drive.id) away.get(drive.by)!.ridden = null
    const err = driven.rides(drive.by, drive.id, drive.on, Date.now(), drive.seat)
    if (!err && drive.on) {
      rode(alive.get(drive.id))
      // Somebody has the seat now: whoever was kept it is told so when they are back, though it be free again by then.
      for (const a of away.values()) if (a.ridden === drive.id && a.seat === (drive.seat ?? 'driver')) { a.ridden = null; a.lost = drive.id }
    }
    if (id !== undefined) parentPort.postMessage({ id, error: err })
    return
  }
  if (passive) return parentPort.postMessage({ id, ...harm.ask(passive) })
  if (said.hits) return void hits.judge(said.hits.by, said.hits.list, Date.now())
  if (drive?.radio) return driven.tunes(drive.by, drive.id, drive.radio)
  // (A passenger does not steer, whatever their page says.)
  if (drive && (driven.held(drive.id) || away.has(drive.by!) || !driven.steers(drive.by!, drive.id))) return // (Said by nobody, it is nobody's to steer.)
  if (drive) { const a = alive.get(drive.id); if (a) { a.ridden = Date.now(); a.asked = drive.go; if (drive.go || drive.turn || drive.rise || drive.roll || drive.jump || drive.boost) rode(a) } if (a && core.living_drive(a.body, drive.go, drive.turn, drive.rise, drive.roll ? 1 : 0, drive.jump ? 1 : 0)) { core.living_drive_aux?.(a.body, drive.boost ? 1 : 0, drive.wetness ?? NaN, NaN); nudged = true } return }
  // A world started again: each thing that lived gets up where it last slept.
  if (revive) return live(revive.id, revive.controls, revive.rows, false, text(revive.name ?? '', 40))
  // Someone has joined: where everything is is said once more, for what sleeps says nothing by itself.
  if (nudge) { nudged = true; for (const p of folk.values()) if (p.skin) p.skinAt = 0; else if (p.rule) { if (p.move) p.move.told = -1; tell(p) } return }
  if (asks) return parentPort.postMessage({ id, ...seat(asks) })
  // A page's own body: its eyes are where its view is.
  if (here) {
    // (Answered once it has been heard, or not, with where the world has them: the door goes by it, and their page hears if it is held.)
    if (id !== undefined) queueMicrotask(() => { const p = folk.get(here.by); parentPort.postMessage({ id, at: p?.at && !p.seat ? [p.at[0], p.at[1] + EYES + 0.5, p.at[2]] : null, held: places.held(here.by) }) })
    const old = folk.get(here.by)
    if (old?.seat) return
    // Each telling is a request of its own and can overtake another, so the page numbers them by its clock. One no newer
    // than the newest heard, or numbered further ahead than time has gone here since the first, is not heard at all, not
    // even as a sign of life: whoever's numbering went wrong is forgotten in PAGE_STAYS seconds, and starts afresh.
    // A page built before the numbering says none: it is seen where it stands and carries no emote, and once someone has
    // numbered a telling nothing unnumbered is heard from them.
    const heard = performance.now(), numbered = here.seq !== undefined
    if (old && old.seq !== undefined && (!numbered || here.seq! <= old.seq || here.seq! - heard > old.lead!)) return
    const p = old ?? { by: here.by, seat: false, goal: null, down: 0, flinch: 0 } as Body // (Their name and where they are come below, before anybody hears of them.)
    if (numbered) { if (p.seq === undefined) p.lead = here.seq! - heard + SEQ_AHEAD; p.seq = here.seq }
    // Someone back after their page loaded again: how a rule had them look is theirs still (if that rule is still here), and their page is told what their body can do.
    const back = old ? undefined : away.get(here.by)
    if (back) { away.delete(here.by); if (back.look && body.shapes(here.by)) p.look = back.look; setTimeout(() => body.say(), 0) }
    if (back?.ridden || back?.lost) {
      Object.assign(p, { at: back.at, yaw: here.yaw, name: here.name })
      folk.set(here.by, p)
      if (back.ridden && driven.resume(here.by, back.ridden, back.seat, Date.now())) mark(p, steppedAt, back.ridden)
      else p.lostRide = back.ridden ?? back.lost
    }
    // One who rides is where their thing is (rules/things.ts), not where their page's eye is.
    // A stranger's page is taken at its word no further than anybody can go (rules/honest-place.ts): else they stay where they were.
    const told: Vec3 = [here.at[0], here.at[1] - EYES - 0.5, here.at[2]]
    if (driven.seatOf(here.by)) { Object.assign(p, { name: here.name, last: Date.now() }); if (here.judged) places.carried(here.by, p.at ?? told, heard, here.travel) }
    else Object.assign(p, { name: here.name, at: here.judged ? [...places.heard(here.by, { from: old?.at, to: told, now: heard, travel: here.travel, rate: body.rate })] : told, yaw: here.yaw % (2 * Math.PI), frame: here.frame, last: Date.now() })
    if (!driven.seatOf(here.by)) markHeard(p, Date.now(), here.seq, performance.now())
    else if (here.act?.c && !here.act.c[3]) hits.walks(p, told, Date.now())
    // What their figure is doing is said with every telling for as long as it does it: none is nothing.
    // (In a seat, only how they get to it, for a passenger has theirs before the door is open; and that they are down: they are not out of it yet.)
    const f = (here.act?.f ?? 0) & (DOWN | OUT)
    p.act = !driven.seatOf(here.by) ? here.act : here.act?.c || f ? { ...(here.act!.c ? { c: here.act!.c } : {}), ...(f ? { f } : {}) } : undefined
    hits.says(here.by, ((p.act?.f ?? 0) & OUT) !== 0, Date.now())
    // The body they wear, kept until they say another: a page does not say it with every telling.
    if (here.skin && here.skin !== p.skin) { p.skin = here.skin; p.skinAt = 0 }
    // The emote they are doing, said with every telling for as long as it lasts, so one lost on the way ends nothing and
    // leaves nothing on. Only what the wheel offers: a page may not put its body through any other move.
    const e = numbered ? here.emote : undefined
    if (!e || !emotes.has(e.name)) { if (p.emote) p.emote.on = false }
    else {
      if (p.emote?.n !== e.n || p.emote.name !== e.name) p.emote = { n: e.n, name: e.name, since: Date.now() }
      p.emote.on = true
      // The page that plays a rule's one-shot says when it is over (its clock stands and slows as this one cannot see): it then gives way.
      if (p.move && !p.move.stays && e.over === p.move.n) p.move.over = true
    }
    folk.set(here.by, p)
    if (!old) harm.came(here.by)
    // Someone new: their ground is their own from now, if there is a place for them among the players.
    if (GROUND && !old) owners()
    return tell(p)
  }
  if (line) return reply({ id, ...look(line.from, line.to) })
  // A question, answered at once: what a cell is made of, and how high the ground's rule puts the land there.
  if (at) return reply({ id, kind: core.world_kind(at[0], at[1], at[2]), ground: core.ground_at(at[0], at[2]) })
  // What was done before this process began: the edits only, with nothing thrown and nothing let fall.
  if (replay) { if (said.built) builds.replayed(said.built, replay); if (said.loose && !swapping) mends?.heard(replay, 'before'); return void edit(replay, 'replay') }
  // Commit the merged snapshot only. Replaying the request would count a windscreen hit twice.
  if (ask.thing?.bulletGlass !== undefined) {
    const { id: ref, bulletGlass } = ask.thing
    const a = alive.get(ref)
    if (a?.controls.scheme === 'drive') {
      const next = nextBulletGlass(a.damage?.bulletGlass, bulletGlass as BulletGlassEvent) // (serve/protocol.ts lets nothing else in.)
      if (next || a.damage?.bulletGlass) {
        ensureDamage(a).bulletGlass = next
        commitDamage(ref, a)
      }
    }
    if (id !== undefined) reply({ id, done: true })
    return
  }
  // A thing picked up or put down: the ask is made whole here (its edit, what the hand carries), or said why not.
  // A hand that is full puts down what it holds, at its owner's feet, before it takes another: nobody is told no.
  // Someone throws what they hold, themselves: nothing of the ask is kept (the thing's going is, when it leaves the hand).
  if (ask.director) {
    const director = readDirectorCommand(ask.director)
    if (!director) return reply({ id, error: 'Invalid director command' })
    if (director.kind === 'spawn-ramp') directorRamp(ask.by, director)
    parentPort.postMessage({ director })
    return reply({ id, done: true })
  }
  if (ask.extraction) return reply({ id, error: extractionAsk(ask.by, ask.extraction) })
  if (ask.minigame) {
    try { installGame('page/' + ask.by, ask.minigame.rules) }
    catch (e) { return reply({ id, error: (e as Error).message }) }
    return reply({ id, done: true })
  }
  if (ask.shots) { shoot(ask.shots, ask.guard, ask.by); shotsUntil = performance.now() + IN_FLIGHT; nudged = true; if (id !== undefined) reply({ id, done: true }); return }
  if (ask.throw !== undefined) { const why = blow.toss(ask.by, ask.to!); if (why) parentPort.postMessage({ refused: { by: ask.by, why } }); return }
  if (ask.hold !== undefined && grasp!.of(ask.by)) {
    const why = lay({ by: ask.by, put: true })
    if (why) return parentPort.postMessage({ refused: { by: ask.by, why: `could not put down what you hold: ${why}`, hold: ask.hold } })
  }
  if (ask.hold !== undefined || ask.put !== undefined) { const why = ask.hold !== undefined ? grasp!.hold(ask as HoldAsk, rows) : grasp!.put(ask as PutAsk); if (why) return parentPort.postMessage({ refused: { by: ask.by, why, ...(ask.hold !== undefined ? { hold: ask.hold } : {}) } }) }
  // A living thing taken out, awake or asleep: its body goes, wherever it has gone, and nothing of where it was made is
  // emptied (its cells left the world when it first lived).
  if (ask.gone && !ask.thing && alive.has(ask.gone)) unplace(ask)
  // Whether what this ask does may be healed back (anchor-zones.ts): not what a made thing is put, taken or held by.
  // Nor an edit too big to be healed (`healable`).
  const loose = !ask.thing && ask.gone === undefined && ask.put === undefined && ask.hold === undefined && !(zones && ask.edit && !healable(ask.edit)) ? 'loose' : 'kept'
  // A blast or a ball of cells is told again as the rows it changed, so that a heal can take their place in the world's
  // file: the echo says so, and compacting drops it (serve.ts).
  if (zones && loose === 'loose' && (ask.blast || (ask.edit && [...blocksOf(ask.edit)].some((b) => b.ball) && [...blocksOf(ask.edit)].every((b) => b.ball || b.per === 1)))) ask.restated = true
  // Echo only after the core accepts the ask (so a wasm trap never persists an unapplied ask), while still preceding `told(...)` on the stream.
  let echoed = false
  const emitEcho = () => { if (!echoed) { echoed = true; parentPort.postMessage({ echo: ask }) } }
  // A thing taken out that lives: its body goes, wherever it has gone, as a rule's thing taken away does. (Its record goes with the echo.)
  if (ask.gone && !ask.edit) {
    const a = alive.get(ask.gone)
    if (a) {
      const body = a.body
      alive.delete(ask.gone)
      const n = body ? core.living_vanish(body) : 0
      emitEcho()
      if (body) told(n, false, 'kept')
      parentPort.postMessage({ living: { thing: ask.gone, body: 0 } })
      nudged = true
    } else emitEcho()
    removeMadeThingFromCity(ask.gone)
    if (id !== undefined) reply({ id, laid: true, loose: 0 })
    return
  }
  if (ask.gone) removeMadeThingFromCity(ask.gone)
  // A rule put in or taken out, or what the realm is called: kept as every ask is, and nothing of the cells' to do.
  if (ask.rule) { emitEcho(); return void plugging.then(() => ruled.put(ask.rule!, ruled.has(ask.rule!.id) ? 'changed' : 'put')) }
  if (ask.unrule) { emitEcho(); return drop(ask.unrule) }
  if (ask.realm) { emitEcho(); return }
  if (ask.blast) {
    rouse(ask.blast, ask.radius!) // (A blast, a fire and a ball come with how wide they are: serve/protocol.ts.)
    const torn = witness([0, ...ask.blast, ask.radius!, 0], 'loose')
    harm.did(ask.by, ask.blast, ask.radius)
    const n = harm.sparingFrom(ask.by, ask.blast, ask.radius!, () => core.bodies_blast(ask.blast![0], ask.blast![1], ask.blast![2], ask.radius!, -1, ask.spark ? 1 : 0))
    emitEcho()
    shock(ask.blast, ask.radius!, ask.by)
    told(n, true, 'loose', torn)
  }
  else if (ask.ignite) { harm.did(ask.by, ask.ignite, ask.radius); harm.lit(ask.by, ask.ignite, ask.radius!); core.bodies_ignite(ask.ignite[0], ask.ignite[1], ask.ignite[2], ask.radius!); const n = core.bodies_flush ? core.bodies_flush() : core.bodies_advance(0); emitEcho(); told(n, false) }
  else if (ask.ball) {
    const n = core.bodies_throw(...ask.ball.from, ...ask.ball.speed, ask.ball.radius, ask.ball.kind)
    blow.cannon(n, ask.by, Date.now())
    harm.did(ask.by, ask.ball.from, ask.ball.radius)
    emitEcho()
    told(n, false)
  }
  // Asked to say it was done (`wait`): it was.
  if ((ask.blast || ask.ignite || ask.ball) && id !== undefined) reply({ id, done: true })
  else if (ask.edit) {
    const changed = edit(ask.edit, loose)
    // A thing that comes with its controls lives at once: before the world is asked what the edit left unheld, or a
    // car set down on a sloping street would be let fall as loose cells first.
    if (ask.thing?.controls !== undefined) {
      if (ask.thing.controls && typeof ask.thing.controls === 'object' && 'damage' in ask.thing.controls) {
        const c = { ...ask.thing.controls }; delete c.damage; ask.thing.controls = c
      }
      live(ask.thing.id, ask.thing.controls, ask.edit.slice(2), true, text(ask.thing.name ?? '', 40), emitEcho)
    }
    if (ask.thing && bringing.has(ask.thing.id)) {
      const b = bringing.get(ask.thing.id)!
      bringing.delete(ask.thing.id)
      const a = alive.get(ask.thing.id)
      if (a && a.body && Number.isFinite(b.yaw)) {
        const half = (Math.PI / 2 - b.yaw!) / 2
        core.living_place(a.body, b.mid[0], b.mid[1], b.mid[2], 0, Math.sin(half), 0, Math.cos(half))
        nudged = true
      }
      b.done?.(!!a)
    }
    const before = core.bodies_count(), n = core.bodies_release(ask.release![0], ask.release![1], ask.release![2], 0)
    emitEcho()
    if (ask.thing) syncMadeThingToCity(ask.thing, { emit: true, now: Date.now() })
    // Asked to say how it went (an ask with `wait`, make/place.ts `send`): how many bodies the edit left loose, now that it is laid.
    if (id !== undefined) reply({ id, laid: true, loose: Math.max(0, core.bodies_count() - before), ...(ask.thing?.controls !== undefined ? { alive: alive.has(ask.thing.id) } : {}) })
    told(n, true, loose, ask.restated ? changed : [])
  }
  // A thing that is there, given controls with a motor, lives from now on (the server sent its cells with the ask).
  else if (ask.thing) {
    if (ask.thing.controls !== undefined) {
      if (ask.thing.controls && typeof ask.thing.controls === 'object' && 'damage' in ask.thing.controls) {
        const c = { ...ask.thing.controls }; delete c.damage; ask.thing.controls = c
      }
      const merged = live(ask.thing.id, ask.thing.controls, rows, true, text(ask.thing.name ?? '', 40), emitEcho)
      if (merged) ask.thing.controls = merged
    }
    emitEcho()
    syncMadeThingToCity(ask.thing, { emit: false, now: Date.now() })
  }
  emitEcho()
  // Water may have been let out: it is found when the world is next moved on.
  nudged = true
}

// ── What is said, and the ground it waits for (#526) ─────────────────────────
// In the town everything said is done at once, in the order it came, as it always was. In a released world:
//   - people come first. The ground round where one arrives is always held, and so is the ground round each of up to
//     PLAYERS people here (pages, and seats that have spoken lately), first come: their own ground (bay.ts `owning`),
//     which nothing else can take. Everything else that wants ground (a question about a place nobody is at, a blast in
//     the sky, a seat parked for a while) takes it from a small spare share (serve.ts --tiles-most), is the first let
//     go, and is refused when the spare is used up. A living thing or a rule's actor where nobody's own ground is held
//     sleeps and holds nothing: it wakes when someone comes near.
//   - a question (what is at a cell, a look, the tops of a box, what a seat sees round it) waits for its own ground and
//     for nothing else, and is answered as soon as it is held, out of turn;
//   - what changes the world (an ask, a seat that joins or walks, an edit kept from before, a rule, a swap of the core)
//     waits for its own ground and for every change before it whose place meets its own: if one of those was not
//     done, neither is it. Changes elsewhere go on. What has no place (a rule, a thing's record) waits for nothing;
//     the world's own history and a swap of its core wait for everything before them, and everything after waits for them;
//   - the rest (where a page's eye is, what is said, a rider's hands, a rule's act) waits for no ground at all.
// Each asks for its tiles as it arrives and waits at most GROUND_WAIT for them: then a question is answered why not
// (503), a change is refused and its asker told why (a page through its ask's own answer), and nothing is answered
// as water. What it waited for is held for it (`pins`) until it is done, so it is done on that ground.
/** How far round a place an ask holds the ground (cells): its pieces fly there. How far round a body: what it walks and sees. How far round a living thing or an actor: what it stands on. */
const ASK_REACH = 600, BODY_REACH = 2000, THING_REACH = 300
/** The most people whose own ground the world holds (serve.ts --most). */
const PLAYERS = GROUND?.players ?? 8
/** Seconds after its last word that a seat still has its own ground: after that it is parked, and holds none of its own. */
const PARKED_AFTER = 30
/** Who has one of the PLAYERS places now, by name: kept while they are here, given to whoever comes next once free. */
const players = new Set<string>()
/** Joins and walks not yet done: {by, box}. Their ground is the seat's own (if it has a place) from when they are asked. */
const arriving = new Set<Arriving>()
/** The box of cells round a place, [x0, z0, x1, z1]. */
const around = (x: number, z: number, r: number): Columns => [Math.round(x) - r, Math.round(z) - r, Math.round(x) + r + 1, Math.round(z) + r + 1]
/** Whether someone is here as a person now: a page that has said where it is, a seat that has spoken lately, walks or rides. */
const present = (p: Person, now: number) => !p.rule && (!p.seat || now - p.last < PARKED_AFTER * 1000 || !!p.goal || !!driven.seatOf(p.by))
/** The boxes of everyone's own ground: where one arrives, and round each who has a place. Places are given and taken here. */
function owners(now = Date.now(), c = core) {
  const waiting = new Set([...arriving].map((j) => j.by))
  for (const by of players) { const p = folk.get(by); if (!waiting.has(by) && !(p && present(p, now))) players.delete(by) }
  for (const p of folk.values()) if (players.size < PLAYERS && present(p, now)) players.add(p.by)
  for (const j of arriving) if (players.size < PLAYERS) players.add(j.by)
  const a = arrival(), boxes: number[][] = a ? [around(a[0], a[a.length - 1], BODY_REACH + 64)] : []
  for (const by of players) { const p = folk.get(by); if (p) boxes.push(around(p.at[0], p.at[2], BODY_REACH)) }
  for (const j of arriving) if (players.has(j.by)) boxes.push(j.box)
  owning(c, boxes)
  return boxes
}
/** Whether the ground round a place is someone's own and is held now: a living thing or an actor there is awake. */
const nearSomeone = (at: number[]) => { const b = around(at[0], at[2], THING_REACH); return owned(core, ...b) && holds(core, ...b, 1) }
/** The boxes of the ground, [x0, z0, x1, z1] in cells, that what is said needs held, which are where it acts. */
function boxesOf(said: Said) {
  const out: number[][] = [], round = (v: readonly number[] | null | undefined, r: number, k = 2) => { if (Array.isArray(v) && Number.isFinite(v[0]) && Number.isFinite(v[k])) out.push(around(v[0], v[k], r)) }
  const { ask, at, look: line, tops: area, seat: asks, rows } = said
  round(at, 0)
  if (line) { const long = Math.hypot(...line.to) || 1, end = line.from.map((v, a) => v + (line.to[a] / long) * LOOK); out.push([Math.floor(Math.min(line.from[0], end[0])), Math.floor(Math.min(line.from[2], end[2])), Math.ceil(Math.max(line.from[0], end[0])) + 1, Math.ceil(Math.max(line.from[2], end[2])) + 1]) }
  if (area) out.push(area.box)
  if (asks) { if (asks.op === 'join') round(joinAt(asks), BODY_REACH, 1); else round(folk.get(asks.by)?.at, BODY_REACH) }
  for (const s of (said.valet as Partial<ValetAsk> | undefined)?.spots ?? []) out.push(around(s.x, s.z, THING_REACH))
  if (ask) {
    for (const v of [ask.blast, ask.ignite, ask.ball?.from, ask.release, ask.at, ask.thing?.at]) round(v, ASK_REACH)
    // Where each shot meets something, as far as its page saw; a hand's own ground is held already.
    for (const s of ask.shots ?? []) { const p = placeOf(s); if (p) round(s[0] === ROUND ? [p[0] + s[5] * s[8], 0, p[2] + s[7] * s[8]] : p, s[0] === ROUND ? 100 : LASER_FAR) }
    if (ask.director?.kind === 'spawn-ramp') round([ask.director.x * 10, 0, ask.director.z * 10], ASK_REACH)
    if (ask.box) out.push([ask.box[0] - 96, ask.box[2] - 96, ask.box[3] + 96, ask.box[5] + 96])
    if (rows) round([rows[0], 0, rows[3]], ASK_REACH)
    // What is put down or thrown from a hand has no place but its holder's.
    if (!out.length && (ask.put !== undefined || ask.throw !== undefined || ask.hold !== undefined)) round(folk.get(ask.by)?.at, ASK_REACH)
  }
  return out
}
/** Whether what is said is a question, answered out of turn on its own ground. */
const questionOf = (said: Said) => !!(said.at || said.look || said.tops || said.seat?.op === 'around')
/** Whether what is said changes the world, and so is done in turn. */
const orderedOf = (said: Said) => !!(said.ask || said.valet || said.replay !== undefined || said.revive || said.settle || said.rule || said.swap || said.swapped || ['join', 'walk'].includes(said.seat?.op as string))
/** What waits for everything before it, and everything after for it: the world's own history, and a swap of its core. */
const wholeOf = (said: Said) => !!(said.replay !== undefined || said.swap || said.swapped)
/** What is still done while the core is swapped: the history sent back, things stood up again, and the end of it. */
const swappedOf = (said: Said) => !!(said.replay !== undefined || said.revive || said.swapped)
/** Has the ground round what is said held within GROUND_WAIT, from when it was said: null, or why not. What it waited for stays held for it (`pins`). */
async function groundFor(said: Said, pins: object[]) {
  const whys = await Promise.all(boxesOf(said).map((b) => groundOf(core, b[0], b[1], b[2], b[3], 1, GROUND_WAIT, pins)))
  fresh()
  return whys.find((w) => w) ?? null
}
/** What could not be done because a change before it at the same place was not. */
const BEFORE = 'something asked before this at the same place was not done, so neither is this: '
/** Tells whoever asked that it was not done, and why. */
function refuse(said: Said, why: string) {
  const words = why === 'full' ? FULL : why.startsWith?.(BEFORE) ? why : UNHELD
  if (said.ask?.thing?.id && bringing.has(said.ask.thing.id)) {
    const b = bringing.get(said.ask.thing.id)!
    bringing.delete(said.ask.thing.id)
    b.done?.(false, words)
  }
  if (said.ask) { console.error(`an ask was not done: ${words}`); parentPort.postMessage({ refused: { by: said.ask.by, why: words, ...(said.ask.hold !== undefined ? { hold: said.ask.hold } : {}), ...(said.ask.thing?.id ? { thing: said.ask.thing.id } : {}), ...(said.ask.gone ? { gone: said.ask.gone } : {}) } }) }
  if (said.id !== undefined) parentPort.postMessage({ id: said.id, error: words })
  return words
}
/** An ask that takes out a living thing, without the cells of where it was made. */
const unplace = (ask: WorldAsk) => { delete ask.edit; delete ask.box; delete ask.release }
/** Set once something could not be done: nothing more is, and the world stops. */
let stopped = false
const fail = (e: unknown) => { stopped = true; setImmediate(() => { throw e }) }
/** Does what is said (and what a swap held meanwhile, in the order it came). In the town at once; in a released world by its kind. */
function hear(said: Said): void {
  if (stopped) return
  if (!GROUND) {
    // A pair (`then`, serve.ts) is its two asks, one after the other.
    const { then, ...one } = said
    for (const p of then ? [one, then] : [said]) { const more = handle(p); if (Array.isArray(more)) for (const m of more) hear(m) }
    return
  }
  // A living thing taken out needs no ground (`handle`): it goes wherever it is, even asleep where nobody is.
  if (said.ask?.gone && !said.ask.thing && alive.has(said.ask.gone)) unplace(said.ask)
  if (orderedOf(said)) return void changes([said])
  if (!questionOf(said)) { const more = handle(said); if (Array.isArray(more)) changes(more); return }
  // While the core is swapped a question waits with everything else (`handle` keeps it), and asks its ground after.
  if (swapping) return void handle(said)
  const pins: object[] = []
  void groundFor(said, pins).then((why) => {
    try { if (stopped) return; if (why) return void refuse(said, why); handle(said) } finally { unpin(pins) }
  }).catch(fail)
}
/** What changes the world and is not yet done, in the order it came: {said, parts, at (where it acts), whole, pins, why (undefined until its ground is had or not)}. */
const pending: Pending[] = []
/** Whether two boxes of cells meet. */
const meet = (a: number[], b: number[]) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3]
/** Whether a change must wait for one before it: either waits for everything, or their places meet. */
const clash = (before: Pending, item: Pending) => before.whole || item.whole || before.at.some((a) => item.at.some((b) => meet(a, b)))
/** Changes, in the order they came, put in line (at `at`, else last), each asking for its ground as it comes. */
function changes(said: Said[], at = pending.length) {
  const items = said.filter((m) => !stopped).map((m) => {
    // Two asks that are one (a thing made in place of another, serve.ts): both stand on their ground, or neither is done.
    const { then, ...one } = m, parts = then ? [one, then] : [m]
    const item: Pending = { said: m, parts, at: parts.flatMap(boxesOf), whole: wholeOf(m), pins: [], why: undefined }
    // A seat that joins or walks: its ground is its own from now, if it has a place among the players (`owners`).
    item.seat = m.seat ? { by: m.seat.by, box: item.at[0] } : null
    if (item.seat?.box) { arriving.add(item.seat); owners() }
    // Not while the core is swapped (what is held then asks for its ground once the new core is in).
    if (!item.at.length || (swapping && !swappedOf(m))) item.why = null
    // (Done with before its ground came, refused for one before it: what it waited for is let go as it comes.)
    else void Promise.all(parts.map((p) => groundFor(p, item.pins))).then((w) => { if (item.over) return void unpin(item.pins.splice(0)); item.why = w.find((x) => x) ?? null; pump() }).catch(fail)
    return item
  })
  pending.splice(at, 0, ...items)
  pump()
}
let repliedId: number | undefined = undefined
const reply = (msg: Answered) => { repliedId = msg.id; parentPort.postMessage(msg) }
let pumping = false, again = false
/** Does every change that may be done now: its ground is had (or not) and nothing before it at its place is waiting. */
function pump() {
  if (pumping) { again = true; return }
  pumping = true
  try {
    do {
      again = false
      for (let i = 0; i < pending.length && !stopped; i++) {
        const item = pending[i]
        if (pending.slice(0, i).some((before) => clash(before, item))) continue
        // While the core is swapped, kept as it came, to be done once the new one is whole (`handle` gives it back).
        if (swapping && !swappedOf(item.said)) { pending.splice(i, 1); done(item); swapping.held.push(item.said); again = true; break }
        if (item.why === undefined) continue
        pending.splice(i, 1)
        if (item.why) {
          // Not done, and nor is anything after it whose place meets its own, however that came out.
          const words = item.parts.map((p) => refuse(p, item.why!))[0], gone = [item]
          for (let k = i; k < pending.length;) {
            const later = pending[k]
            if (gone.some((g) => clash(g, later)) && !later.whole) { pending.splice(k, 1); gone.push(later); for (const p of later.parts) refuse(p, words.startsWith(BEFORE) ? words : BEFORE + words); done(later) } else k++
          }
          done(item)
        } else {
          for (const p of item.parts) {
            repliedId = undefined
            const more = handle(p)
            // Asked to say when it is done (serve.ts, a page's ask in a released world): it is, unless handle() already answered this id.
            if (p.ask && p.id !== undefined && repliedId !== p.id) parentPort.postMessage({ id: p.id, done: true })
            // What a swap held, before anything said since.
            if (Array.isArray(more)) { const ordered = more.filter(orderedOf); changes(ordered, i); for (const m of more) if (!orderedOf(m)) hear(m) }
          }
          done(item)
        }
        again = true
        break
      }
    } while (again && !stopped)
  } finally { pumping = false }
}
/** A change is done with, whichever way: what it waited on may be let go, and its seat's ground is its own only if it is here. */
function done(item: Pending) { item.over = true; unpin(item.pins.splice(0)); if (item.seat) { arriving.delete(item.seat); owners() } }
// Everyone's own ground once a second, and the living things and actors there woken, or put to sleep where none is;
// then what nobody has been near for a while is let go.
let forgotten = Date.now()
/** Seconds a living thing is out of everyone's ground before it sleeps. */
const SLEEP_AFTER = 5
if (GROUND) setInterval(() => {
  if (swapping || stopped) return
  const now = Date.now()
  void Promise.all(owners(now).map((b) => groundOf(core, b[0], b[1], b[2], b[3], 1)))
    .then(fresh)
    .catch((e) => console.error(`ground refresh failed: ${(e as Error | null)?.message ?? e}`))
  for (const [id, a] of alive) {
    const at = (a.pose ?? a.born)?.at
    if (!at) continue
    const near = nearSomeone(at)
    if (a.body) { if (near) a.out = undefined; else if ((a.out ??= now) <= now - SLEEP_AFTER * 1000) sleep(id, a) }
    // One the core will not stand up (cells it cannot make a body of, a motor it does not read) lives no more, as it never did on main.
    // Its record goes with it: its cells left the world when it first lived, and nothing is to empty where it was made.
    else if (near && !rise(id, a, false)) { alive.delete(id); parentPort.postMessage({ echo: { by: 'the world', gone: id } }); console.error(`the living thing ${id} could not be stood up: it is not alive, and its record is taken out`) }
  }
  for (const p of folk.values()) if (p.rule) p.asleep = !nearSomeone(p.at)
  if (now - forgotten > UNHELD_EVERY) { forgotten = now; forget(core, UNHELD_AFTER) }
}, 1000)
/** Wakes what sleeps where a blast is about to go off (#2590), so that it is struck as what is awake is: without a body it stood through a rocket untouched. Nobody near, it sleeps again. Only where the ground under it is held, as for any blast. */
function rouse(at: readonly number[], radius: number) {
  if (!GROUND) return
  for (const [id, a] of alive) {
    const stands = a.body ? null : (a.pose ?? a.born)?.at
    if (!stands || Math.hypot(at[0] - stands[0], at[1] - stands[1], at[2] - stands[2]) > radius * 3 + 60) continue
    if (holds(core, ...around(stands[0], stands[2], THING_REACH), 1)) rise(id, a, false)
  }
}
/** A living thing nobody is near sleeps (#526): where it is (and any physical damage, #1151) is written into its record, and its body leaves the core until someone comes near (`rise`). */
function sleep(id: string, a: Alive) {
  const pose = a.pose ?? a.born, at = pose.at.map((v) => Math.round(v * 100) / 100) as Vec3, rot = pose.rot.map((v) => Math.round(v * 10000) / 10000) as Quat, was = a.controls.rest
  const movedRest = !was || Math.hypot(at[0] - was.at[0], at[1] - was.at[1], at[2] - was.at[2]) >= 0.05 || Math.abs(rot[0] * was.rot[0] + rot[1] * was.rot[1] + rot[2] * was.rot[2] + rot[3] * was.rot[3]) <= 0.9999
  const dmgChanged = syncPhysicalIntoDamage(a) || Boolean(a.damagePending)
  const dmgSig = a.damage ? damageSignature(a.damage) : null
  const commitDmg = Boolean(dmgChanged && a.damage && dmgSig !== a.lastDamageSig)
  if (movedRest || commitDmg) {
    if (commitDmg && a.damage) {
      a.damage.rev++
      a.lastDamageSig = dmgSig
      a.lastDamageCommit = Date.now()
    }
    a.damagePending = false
    a.controls = { ...a.controls, ...(movedRest ? { rest: { at, rot } } : {}), ...(commitDmg && a.damage ? { damage: compactDamage(a.damage) } : {}) }
    parentPort.postMessage({ echo: { by: 'the world', thing: { id, controls: a.controls } } })
  } else {
    a.damagePending = false
  }
  // Out of `alive`'s bodies first: the core says the body is gone, and that is not its breaking (`heed`).
  const body = a.body
  a.body = 0; a.out = undefined; a.pose = { at, rot }; a.born = { at, rot }; a.rested = false
  told(core.living_vanish(body), false, 'kept', [], valeted(id))
  parentPort.postMessage({ living: { thing: id, body: 0 } })
  nudged = true
}
/** What this process holds of the ground now (serve.ts `/world/ground`): tiles by level, how many finest are people's own and how many more, who has a place, and how many living things sleep. */
const groundHeld = () => (GROUND ? { tiles: tilesHeld(core), ...shares(core), players: players.size, asleep: [...alive.values()].filter((a) => !a.body).length } : null)

// ── Anchor zones: what is asked of them, and healing (#226) ─────────────
/** What serve.ts asks of the zones: how they stand, one kept, one taken out. */
function anchored({ op, zone, remove }: NonNullable<Heard['anchors']>) {
  if (!zones) return { error: 'anchor zones are not on here' }
  if (op === 'add') {
    const before = zones.ephemeralCells
    let added: import('./anchor-zones.ts').AnchorZone
    try { added = zones.addAnchor({ ...zone, createdAt: Date.now() }) } catch (e) { return { error: (e as Error).message } }
    keepZones()
    return { added, promoted: before - zones.ephemeralCells }
  }
  if (op === 'remove') {
    const removed = zones.removeAnchor(remove!)
    if (removed) keepZones()
    return { removed }
  }
  return { stats: { ...zones.stats(), policy: zones.policy } }
}
/** Gives the server what the zones remember, to be written beside the world's file. */
function keepZones() { zonesDirty = false; zonesKept = Date.now(); parentPort.postMessage({ anchorsKept: zones!.serialize() }) }
/** Whether a cell may be made solid again now: not where someone stands or a living thing is. */
function clear(lives: ReturnType<typeof livesNow>, x: number, y: number, z: number) {
  for (const p of folk.values()) if (Math.abs(p.at[0] - x - 0.5) < 3 && Math.abs(p.at[2] - z - 0.5) < 3 && y >= p.at[1] - 1 && y < p.at[1] + TALL) return false
  return !lives.some((l) => l.over(x + 0.5, z + 0.5) && Math.abs(y - l.at[1]) <= l.top - l.at[1] + 1)
}
/**
 * Puts back what has waited its time: an ask of the world's own, told to every page and kept like any edit, and
 * nothing is let fall by it. What goes back to the ground's own cells and what goes back to something made there are
 * said apart (`heal`), since a world's file need keep only the second (anchor-zones.ts `compactLogEntries`).
 */
function heal(now: number) {
  const lives = livesNow()
  const { runs, healedCount } = zones!.stepRegen(now, undefined, (x, y, z, kind) => !kind || clear(lives, x, y, z))
  if (!healedCount) return false
  const to: Record<'ground' | 'built', Cell[]> = { ground: [], built: [] }
  for (const [x0, x1, y, z, kind] of runs) for (let x = x0; x < x1; x++) to[seen!.bare.world_kind(x, y, z) === kind ? 'ground' : 'built'].push({ x, y, z, kind: kind & ~FINE_MARK })
  for (const [what, cells] of Object.entries(to)) {
    if (!cells.length) continue
    const rows = cellRows(cells), words = [1, rows.length, ...rows.flat()]
    parentPort.postMessage({ echo: { by: 'the world', edit: words, box: boxRound(rows), heal: what } })
    edit(words, 'replay')
    // A page counts an answer for each edit it is told of (page/main.ts `asked`), as for one the world lays itself.
    told(core.bodies_flush ? core.bodies_flush() : core.bodies_advance(0), true)
  }
  zonesDirty = true
  nudged = true
  return true
}
if (zones) {
  // Healed since the server was last asked to compact the world's file (and perhaps before this process began).
  let healed = zones.healedTotal > 0, compacted = Date.now()
  setInterval(() => {
    if (swapping || stopped) return
    const now = Date.now()
    healed = heal(now) || healed
    if (healed && now - compacted >= zones.policy.compactIntervalMs) { healed = false; compacted = now; parentPort.postMessage({ compact: true }) }
    // A long memory is written less often: a hundred cells to a millisecond between writes.
    if (zonesDirty && now - zonesKept >= zones.ephemeralCells / 100) keepZones()
  }, 1000)
}

// ── Mending (#2447) ──────────────────────────────────────────────────────
// Holes close by themselves some minutes after they were made: mends.ts says when and where, put-back.ts how.
const back = !workerData.mends ? null : puttingBack({
  core: () => core, post: (m: FromWorld) => parentPort.postMessage(m), told: (n: number, released: boolean) => told(n, released), lives: () => livesNow(), feet: () => mendsPeople().map((p) => p.at),
  // (The solver is woken: half of a lamp may lie a street away, and goes once the lamp stands again.)
  edit: (words: ArrayLike<number>) => { put(core, words, true); nudged = true },
  // Each by a cell in its middle: a box needs those as well whose edge is near it (page/bay/residency.ts `keysOf`).
  tiles: ([x0, , z0, x1, , z1]: Box) => {
    if (!GROUND || holds(core, x0, z0, x1, z1, 1)) return []
    const { size } = levels()[0], reach = 96, on = (v: number) => Math.floor(v / size), out: number[][] = []
    for (let x = on(x0 - reach); x <= on(x1 - 1 + reach); x++) for (let z = on(z0 - reach); z <= on(z1 - 1 + reach); z++) {
      const [mx, mz] = [x, z].map((t) => Math.floor((t + 0.5) * size))
      if (!holds(core, mx, mz, mx + 1, mz + 1, 1)) out.push([mx, mz, mx + 1, mz + 1])
    }
    return out.length ? out : [[x0, z0, x1, z1]]
  },
  hold: async (t: Columns, pins: object[]) => { const why = await groundOf(core, ...t, 1, GROUND_WAIT, pins); fresh(); return why },
  free: unpin,
} as Parameters<typeof puttingBack>[0])
// Whoever is silent while their page loads again comes back to where they stood.
const mendsPeople = () => [...folk.values(), ...[...away.values()].filter((a) => mends!.clock() - a.t < AWAY_KEPT * 1000)]
mends = back && mending({
  ...workerData.mends, ...back, post: (m: FromWorld) => parentPort.postMessage(m), busy: () => !!swapping || stopped, fail: (e: unknown) => fail(e),
  people: mendsPeople,
} as Parameters<typeof mending>[0])

// Its own clock: sixty times a second while anything moves, burns or flows, or a shot is on its way.
let last = performance.now()
const tickTimer = setInterval(() => {
  const now = performance.now(), wallDt = Math.min(0.1, Math.max(0, (now - last) / 1000))
  last = now; steppedAt = Date.now()
  // Not while the core is being swapped or shutting down: the old one must say nothing more, and the new one is not whole yet.
  if (swapping || stopped) { last = performance.now(); return }
  const askDt = wallDt * body.rate
  if (!nudged && now > shotsUntil && !core.bodies_count() && !core.bodies_burning() && !core.bodies_flowing()) {
    if (fireSeen && !core.bodies_burning()) fireSeen = null
    worldClockMs += Math.min(0.1, askDt) * 1000
    return
  }
  nudged = false
  // Ghosts are carried on as their people were going (rules/blows.ts), and all moves by the world's clock, which a rule may slow or quicken (rules/bodies.ts).
  blow.track()
  const n = core.bodies_advance(askDt)
  // The solver goes on in whole steps of its own: where things are now is as of the end of the last whole one.
  if (core.bodies_last_steps && core.bodies_last_pose_dt) { owed = leftOver(owed, core.bodies_last_pose_dt(), core.bodies_last_steps()); steppedAt = Math.round(steppedAt - owed * 1000 / Math.max(0.1, body.rate)) }
  told(n, false)
  const stepped = core.bodies_last_dt ? core.bodies_last_dt() : Math.min(askDt, core.bodies_count() > 48 ? 0.025 : 0.1)
  worldClockMs += stepped * 1000
}, 16)
// What cannot be done stops the world, as it always has (serve.ts says so): never left half done and gone on from.
// Heard from here on, once everything above is ready to do it; what came meanwhile first, in the order it came.
hearing = (said) => { try { hear(said) } catch (e) { fail(e) } }
for (const m of early.splice(0)) hearing(m)
parentPort.postMessage({ ready: true })
