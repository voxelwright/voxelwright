// The game's save (#709): one versioned record in this browser's localStorage that holds what the game remembers of a
// player between visits — where they were on foot, the car they last drove and where they left it, how often they
// have come, whether they have seen the intro, which loading sequence they chose, and their settings.
//
// What is stored, under `voxelwright.save` (SAVE_KEY):
//
//   { "v": 1, "records": { "<name>": { "at": <ms since 1970>, "value": <the record> } | { "at": <ms>, "gone": true } } }
//
// Each record has one owner (the file named beside it in `Records` and `PREFS`) and carries the time it was last
// written. Two tabs merge record by record, newer `at` wins (a cleared record is a `gone` stub with its own time), so
// one tab never overwrites another's whole blob. Street bests and North Beach progress opt into per-field merging.
// For the opening, a deliberate replay starts a new run, and completion or Skip beats checkpoints of the same run.
// Writes are batched in memory and flushed every `flushMs`, on
// `pagehide` and when the page is hidden.
//
// What is never lost:
//   - A blob that does not parse, or a record of a known name that fails its check, is copied to
//     `voxelwright.save.aside` (ASIDE_KEY, the last few, never the same twice) before the store goes on without it.
//   - A blob from a newer build (`v` above SAVE_VERSION) is left exactly where it is: this page runs from memory and
//     writes nothing (`state` is 'newer-save'), so going back to the newer build finds it whole.
//   - Records of names this build does not know are carried through every write unchanged.
//   - A browser that keeps nothing (private mode, blocked storage) gets a store that holds this visit only
//     (`state` 'this-visit'); nothing throws.
//
// The old keys (`village.graphics`, `vw.perfmode`, …, listed in PREFS, and `voxelwright.loader`) are read once, for
// each setting the save has no record of, and never written again. They are left in place, so an older build still
// finds them.
//
// A page that cannot import this module (one that runs before the bundle) reads a record directly:
//
//   JSON.parse(localStorage.getItem('voxelwright.save') || 'null')?.records?.driver?.value
//
// Secrets (provider keys, sign-in tokens, the helper's secret) are not kept here and must never be: they stay in their
// own keys with their own lifetimes (models.ts, connect.ts, ask.ts, sound/radio-providers.ts, studio/).
import { MATTE_FINISH, isRespray, type Respray } from './paint.ts'
import { isCheckpoint, isDriver, starterCar, type BayCheckpoint, type Driver } from './driver.ts'

/** Where the save lives in localStorage. */
export const SAVE_KEY = 'voxelwright.save'
/** Where unreadable saves and records are kept aside, newest last. */
export const ASIDE_KEY = 'voxelwright.save.aside'
/** The format this build writes. A blob with a higher `v` is a newer build's and is never written over. */
// Version 2 keeps all version 1 records. Older builds must leave Bay 2
// checkpoints and the new starter models alone when their tabs wake up.
export const SAVE_VERSION = 2
/** How many unreadable copies are kept aside. */
export const ASIDE_LIMIT = 4
/** How long a write waits in memory before it is flushed (ms). */
export const FLUSH_MS = 2000

/** A place in the world: cells (10 cm) in world coordinates, and the facing in radians (0 = north, -z). */
export interface Pose { x: number; y: number; z: number; yaw: number }
/** Which world a pose belongs to: the realm's id (local.ts `LOCAL.id`) and the release digest it was drawn from. Null where the page has none. */
export interface Pinned { realm: string | null; release: string | null }

/** Where the player last stood on foot. Not written in a shared world, a scenario, or while the intro or arrival plays. */
export interface PlaceRecord extends Pose, Pinned {}

/**
 * What car it was, enough to make it again:
 * - `summon`: the garage's car (summon.ts `CarChoice`: `model` a key of `carModels`, `color` a key of `carColors`).
 * - `street`: a street car the player took, or the realm's kept car (street.ts `Model.id` and its paint variant, -1 its
 *   base paint). Its model id is also a garage model where it is in `fleetModels` (valet-models.ts), which is how it
 *   is made again (#711, summon.ts `restore`); `coat` is the paint word its body was drawn in (kinds.rs: the colour in
 *   bits 8-15), so it is made again in its colour without the street's library.
 * - `other`: anything else that drives (a made thing, a kept library car): named only, not made again.
 * `respray` is the paint a garage sprayed it (#711, paint.ts `Respray`): the colour and finish it is made again in.
 */
export type CarKind =
  | { from: 'summon'; model: string; color: string; rims?: 'bronze'; respray?: Respray }
  | { from: 'street'; model: string; paint: number; name: string; coat?: number; respray?: Respray }
  | { from: 'other'; name: string }

/** The last car the player drove, and where it was when they got out (or when the page closed with them in it). */
export interface CarRecord extends Pinned {
  car: CarKind
  pose: Pose
  /** When they last drove it (ms since 1970). */
  left: number
}

/** How often this browser has come. */
export interface VisitRecord { first: number; last: number; count: number }

/** Whether the first-visit intro has played (#712). `stage` is the stage it was skipped at. */
export type IntroRecord = { run?: number } & (
  | { state: 'unseen'; bay?: BayCheckpoint }
  | { state: 'skipped'; stage: string }
  | { state: 'completed' }
)

/** The loading sequence the player chose (#710). */
export interface LoaderRecord { id: string }

/**
 * The player's unified in-game money balance (#1087): credited by deliveries and spent on
 * delivery upgrades, garage services, and Auto Stores.
 */
export interface MoneyRecord {
  /** Current spendable balance in dollars (finite, >= 0, rounded to cents). */
  balance: number
  /** Cumulative lifetime earnings in dollars (finite, >= 0). */
  earned: number
  /** Cumulative lifetime spend in dollars (finite, >= 0). */
  spent: number
}

/** Every typed record, by name. Owner of each: place, car, visit — remember.ts; intro — intro/ (#712); loader — the loading screen once chosen in the settings (#710), read by nothing now that there is one, and kept so old saves stay sound; money — money.ts (#1087). */
/** An owned car, its original coat (none for the factory colour) and when it was acquired. */
export interface OwnedCarRecord { model: string; respray?: Respray; bought: number }
/** The player's bought cars (owner: auto-stores.ts); the Valet marks them. */
export interface OwnedRecord { cars: OwnedCarRecord[] }
export interface Records {
  owned: OwnedRecord
  place: PlaceRecord
  car: CarRecord
  visit: VisitRecord
  intro: IntroRecord
  /** The first ID issued with the keys. Replaying the intro only changes the current checkpoint. */
  driver: Driver
  loader: LoaderRecord
  money: MoneyRecord
}
export type RecordName = keyof Records

/**
 * Settings and small progress kept as the strings their owners always wrote, each under its old key's name (record
 * `pref:<key>`). The owner parses and checks its own string, as before. Owner file beside each.
 */
export const PREFS = {
  'village.graphics': 'main.ts',
  'village.windowEffect': 'main.ts',
  'village.resolution': 'main.ts',
  'village.upscaler': 'main.ts',
  'village.realm': 'realms.ts',
  'village.name': 'presence.ts, join-link.ts',
  'village.skin': 'player-look.ts',
  'village.known': 'join-link.ts',
  'village.sf.lockers': 'eggs-lockers.ts',
  'village.sf.jetpack': 'jetpack-kept.ts',
  'village.sf.jetpack.hunt': 'jetpack-kept.ts',
  'voxelwright.look.theme': 'looks.ts',
  'voxelwright.map.recents.v1': 'map-search.ts',
  'voxelwright.skyline.youtube': 'youtube-skyline.ts',
  'voxelwright.stunts.v1': 'stunts.ts',
  'voxelwright.radio.pref': 'sound/radio.ts',
  'voxelwright.race.best.v1': 'racing/race-core.ts',
  'vw.drive-touch.v1': 'drive-touch.ts',
  'vw.perfmode': 'perf-mode.ts',
  'vw.tier': 'perf-mode.ts',
  'vw.doorsmash.v1': 'delivery.ts',
  'vw.street-records.v1': 'street-records.ts',
  'vw.free-roam.v1': 'free-roam-records.ts',
  'vw.ad-boards.v1': 'ad-boards/records.ts',
  'vw.unlocks.v1': 'unlocks.ts',
  'vw.north-beach.v1': 'north-beach.ts',
  'vw.raceTune': 'features/race-tuner.ts',
  'vw.motionblur': 'features/pacing.ts',
  'vw.keybinds.v1': 'actions.ts',
  'vw.cuesRetired.v1': 'play-hud.ts',
  'vw.enteredVehicle.v1': 'hud-enter.ts',
  'vw.openedPhone.v1': 'phone.ts',
  'vw.openedToolWheel.v1': 'play-hud/wheel-cue.ts',
  'vw.uiAccess.v1': 'realm-ui.ts',
  'vw.mousePrefs.v1': 'input.ts',
  'vw.shooterPrefs.v1': 'hud-shell.ts',
  'vw.experimentalTools.v1': 'hud-shell.ts',
  'vw.experimentalDriverCam.v1': 'hud-shell.ts',
  'vw.experimentalSettings.v1': 'hud-shell.ts',
  'vw.speedUnit': 'hud-shell.ts',
  'vw.showSpeedo': 'hud-shell.ts',
  'vw.audioPrefs.v1': 'sound/audio-prefs.ts',
  'vw.fov.v1': 'fov.ts',
} as const
export type PrefKey = keyof typeof PREFS
const isPref = (k: string): k is PrefKey => Object.hasOwn(PREFS, k)
/** The old key the loader's choice was kept under while #710 was built. */
const LEGACY_LOADER = 'voxelwright.loader'

/** What the store reads and writes: localStorage, or a stand-in in a check. */
export interface StorageLike { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void }
/** A Storage-shaped view of the prefs, for modules that already take a `storage` (getItem/setItem/removeItem). Keys outside PREFS throw: a typo is found at once. */
export interface PrefStorage extends StorageLike {
  /** Opt in to combining independent progress from two tabs before either
   * overwrites the other. The owner supplies a bounded, idempotent merge. */
  reconcile?(key: PrefKey, merge: (older: string, newer: string) => string): void
}
interface Listens { addEventListener(type: string, fn: (e: Event) => void): void; removeEventListener(type: string, fn: (e: Event) => void): void }

/**
 * How the store is doing:
 * - `kept`: reading and writing this browser's storage.
 * - `this-visit`: there is no storage to write (blocked, private, or a write failed for lack of room); everything works and is forgotten on close.
 * - `newer-save`: a newer build's save is here; it is left untouched and this page keeps its changes in memory.
 */
export type SaveState = 'kept' | 'this-visit' | 'newer-save'

export interface Save {
  /** A record, or null if there is none (or it was cleared). */
  get<K extends RecordName>(name: K): Records[K] | null
  /** Auto Store purchases plus the starter on the first issued ID, once per model. */
  collection(): readonly OwnedCarRecord[]
  /** Writes a record: in memory now, to storage at the next flush. Throws on a value that fails the record's check (a bug in the caller). */
  set<K extends RecordName>(name: K, value: Records[K]): void
  /** Forgets a record, here and, at the next flush, in every tab. */
  clear(name: RecordName): void
  /** Called when another tab changes the record (not for this tab's own writes). Returns the way to stop. */
  watch<K extends RecordName>(name: K, fn: (value: Records[K] | null) => void): () => void
  /** Settings kept as their owner's strings (PREFS), Storage-shaped. */
  readonly prefs: PrefStorage
  /** Writes what is waiting now. False if it could not be written (no storage, a newer save, no room). */
  flush(): boolean
  readonly state: SaveState
  /** What went wrong last, for the Studio and checks: null while all is well. Never includes a record's contents. */
  readonly problem: string | null
  /** Stops listening and flushes (checks; the page's store lives as long as the page). */
  close(): void
}

export interface SaveOptions {
  /** localStorage, a stand-in, or null for a store that keeps nothing. */
  storage: StorageLike | null
  /** The window: `storage` (other tabs) and `pagehide`. */
  window?: Listens | null
  /** The document: `visibilitychange`. */
  document?: (Listens & { readonly visibilityState?: string }) | null
  now?: () => number
  flushMs?: number
  /** Timers (checks pass their own). */
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
}

type Stored = { at: number; value: unknown } | { at: number; gone: true }
// These records have already passed CHECKS. Older saves belong to the first run.
function compareRecords(name: string, a: Stored, b: Stored) {
  if (name === 'intro' && 'value' in a && 'value' in b) {
    const left = a.value as IntroRecord, right = b.value as IntroRecord
    const runs = (left.run ?? 0) - (right.run ?? 0)
    if (runs) return runs
    // An accepted installation outranks any pending choice in the same
    // run, even if the other tab flushed a queued write with a faster clock.
    const progress = (v: IntroRecord) => v.state !== 'unseen' ? 2 : v.bay?.stage === 'handoff' ? 1 : 0
    const advance = progress(left) - progress(right)
    if (advance) return advance
  }
  return a.at - b.at
}
type Blob = { v: number; records: Record<string, Stored> }

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)
const str = (s: unknown, max = 256): s is string => typeof s === 'string' && s.length > 0 && s.length <= max
const strOrNull = (s: unknown): s is string | null => s === null || str(s)
const obj = (o: unknown): o is Record<string, unknown> => typeof o === 'object' && o !== null && !Array.isArray(o)
const isPose = (p: unknown): p is Pose => obj(p) && finite(p.x) && finite(p.y) && finite(p.z) && finite(p.yaw)
const isPinned = (p: Record<string, unknown>) => strOrNull(p.realm) && strOrNull(p.release)
const isCarKind = (c: unknown): c is CarKind => {
  if (!obj(c)) return false
  switch (c.from) {
    case 'summon': return str(c.model, 64) && str(c.color, 64) && (c.rims === undefined || c.rims === 'bronze') && (c.respray === undefined || isRespray(c.respray))
    case 'street': return str(c.model, 64) && Number.isInteger(c.paint) && (c.paint as number) >= -1 && str(c.name, 128) && (c.coat === undefined || (Number.isInteger(c.coat) && (c.coat as number) >= 0 && (c.coat as number) < 2 ** 31)) && (c.respray === undefined || isRespray(c.respray))
    case 'other': return str(c.name, 128)
    default: return false
  }
}
const INTRO_STATES = new Set(['unseen', 'skipped', 'completed'])

/** Each typed record's check: data from storage or another tab is unknown until it passes. */
const isOwnedCar = (c: unknown): c is OwnedCarRecord => obj(c) && str(c.model, 64) && finite(c.bought) && (c.respray === undefined || isRespray(c.respray))
const CHECKS: { [K in RecordName]: (v: unknown) => v is Records[K] } = {
  owned: (v): v is OwnedRecord => obj(v) && Array.isArray(v.cars) && v.cars.length <= 64 && v.cars.every(isOwnedCar),
  place: (v): v is PlaceRecord => isPose(v) && isPinned(v as unknown as Record<string, unknown>),
  car: (v): v is CarRecord => obj(v) && isCarKind(v.car) && isPose(v.pose) && finite(v.left) && isPinned(v),
  visit: (v): v is VisitRecord => obj(v) && finite(v.first) && finite(v.last) && Number.isInteger(v.count) && (v.count as number) >= 0,
  intro: (v): v is IntroRecord => obj(v) && typeof v.state === 'string' && INTRO_STATES.has(v.state)
    && (v.run === undefined || (Number.isSafeInteger(v.run) && (v.run as number) >= 0))
    && (v.state !== 'skipped' || str(v.stage, 64)) && (v.state !== 'unseen' || v.bay === undefined || isCheckpoint(v.bay)),
  driver: isDriver,
  loader: (v): v is LoaderRecord => obj(v) && str(v.id, 64),
  money: (v): v is MoneyRecord => obj(v) && finite(v.balance) && (v.balance as number) >= 0 && finite(v.earned) && (v.earned as number) >= 0 && finite(v.spent) && (v.spent as number) >= 0,
}
const isRecordName = (n: string): n is RecordName => Object.hasOwn(CHECKS, n)

// Builds before Matte (#1359) refuse its finish id and put the whole record aside, every other owned car with it. So
// storage keeps Matte as Satin with a `matte` mark those builds ignore and carry along; `get` and `watch` undo it.
const SATIN_FINISH = 2
type KeptRespray = Respray & { matte?: boolean }
const keepRespray = (r: Respray): KeptRespray => (r.finish === MATTE_FINISH ? { ...r, finish: SATIN_FINISH, matte: true } : r)
const readRespray = (r: KeptRespray): Respray => {
  if (r.matte !== true || r.finish !== SATIN_FINISH) return r
  const { matte: _, ...rest } = r
  return { ...rest, finish: MATTE_FINISH }
}
/** A record with `f` applied to each respray in it (the owned cars' and the last car's); itself when nothing changed. */
function mapResprays(name: string, value: unknown, f: (r: Respray) => Respray): unknown {
  const car = <C>(c: C): C => {
    const was = (c as { respray?: Respray }).respray
    const now = was && f(was)
    return now === was ? c : { ...c, respray: now }
  }
  if (name === 'owned') {
    const v = value as OwnedRecord, cars = v.cars.map(car)
    return cars.some((c, i) => c !== v.cars[i]) ? { ...v, cars } : v
  }
  if (name === 'car') {
    const v = value as CarRecord, now = car(v.car)
    return now === v.car ? v : { ...v, car: now }
  }
  return value
}
const PREF = 'pref:'

/** Whether a stored entry is well formed for its name. Unknown names pass (a newer build's, carried through). */
function sound(name: string, e: unknown): e is Stored {
  if (!obj(e) || !finite(e.at)) return false
  if (e.gone === true) return true
  if (!('value' in e)) return false
  if (isRecordName(name)) return CHECKS[name](e.value)
  if (name.startsWith(PREF)) return typeof e.value === 'string'
  return true
}

type Read =
  | { kind: 'none' }
  | { kind: 'ok'; blob: Blob; bad: [string, unknown][] }
  | { kind: 'unreadable'; raw: string }
  | { kind: 'newer'; v: number }

/** Reads a blob's text: what it holds, which of its records fail their checks, or why it cannot be used. */
export function parseSave(raw: string | null): Read {
  if (raw === null) return { kind: 'none' }
  let data: unknown
  try { data = JSON.parse(raw) } catch { return { kind: 'unreadable', raw } }
  if (!obj(data) || !Number.isInteger(data.v) || (data.v as number) < 1 || !obj(data.records)) return { kind: 'unreadable', raw }
  if ((data.v as number) > SAVE_VERSION) return { kind: 'newer', v: data.v as number }
  const records: Record<string, Stored> = {}, bad: [string, unknown][] = []
  for (const [name, e] of Object.entries(data.records)) {
    if (sound(name, e)) records[name] = e
    else bad.push([name, e])
  }
  return { kind: 'ok', blob: { v: SAVE_VERSION, records }, bad }
}

/** Opens a store over `storage`. The page has one, `save`; checks open their own. */
export function openSave(o: SaveOptions): Save {
  const now = o.now ?? Date.now
  const flushMs = o.flushMs ?? FLUSH_MS
  const setTimer = o.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = o.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>))
  let storage = o.storage
  let state: SaveState = storage ? 'kept' : 'this-visit'
  let problem: string | null = null
  /** This tab's view of every record, its own writes and what it has read. */
  const mem = new Map<string, Stored>()
  /** Records written here and not yet flushed. */
  const dirty = new Set<string>()
  const mergers = new Map<string, (older: string, newer: string) => string>()
  const watchers = new Map<string, Set<(v: unknown) => void>>()
  let timer: unknown = null

  const readRaw = (k: string): string | null => { try { return storage?.getItem(k) ?? null } catch { return null } }

  /** Keeps a copy of something unreadable, newest last, at most ASIDE_LIMIT, and never the same text twice. */
  const aside = (why: string, raw: string) => {
    if (!storage) return
    try {
      let list: unknown = null
      try { list = JSON.parse(storage.getItem(ASIDE_KEY) ?? '[]') } catch { /* an unreadable aside list starts again */ }
      const kept = Array.isArray(list) ? list.filter((x): x is { at: number; why: string; raw: string } => obj(x) && typeof x.raw === 'string') : []
      if (kept.some((x) => x.raw === raw)) return
      kept.push({ at: now(), why, raw })
      storage.setItem(ASIDE_KEY, JSON.stringify(kept.slice(-ASIDE_LIMIT)))
    } catch { problem = 'could not keep an unreadable save aside' }
  }

  /** Adopts what storage holds for each record this tab has not written since: newer wins. Tells watchers. */
  const adopt = (records: Record<string, Stored>, tell: boolean) => {
    for (const [name, e] of Object.entries(records)) {
      const mine = mem.get(name)
      const merge = mergers.get(name)
      if (merge && mine && 'value' in mine && 'value' in e && mine.value !== e.value) {
        const a = mine.value as string, b = e.value as string
        const value = mine.at < e.at || (mine.at === e.at && a < b) ? merge(a, b) : merge(b, a)
        if (value === a && mine.at > e.at) continue
        if (value !== b || mine.at > e.at) {
          mem.set(name, { at: Math.max(mine.at, e.at) + 1, value })
          dirty.add(name)
          continue
        }
      } else if (mine && compareRecords(name, mine, e) >= 0) continue
      mem.set(name, e)
      dirty.delete(name)
      if (tell) for (const fn of watchers.get(name) ?? []) fn('gone' in e ? null : mapResprays(name, e.value, readRespray))
    }
  }

  /**
   * Reads the old keys into records written now, for each setting the save has no record of (not even a cleared one):
   * all of them the first time, and later a key a newer build added to PREFS, so a setting moved in later is not lost.
   */
  const migrate = () => {
    const at = now()
    for (const key of Object.keys(PREFS)) {
      if (mem.has(PREF + key)) continue
      const v = readRaw(key)
      if (v !== null) { mem.set(PREF + key, { at, value: v }); dirty.add(PREF + key) }
    }
    const loader = mem.has('loader') ? null : readRaw(LEGACY_LOADER)
    if (loader !== null && CHECKS.loader({ id: loader })) { mem.set('loader', { at, value: { id: loader } }); dirty.add('loader') }
  }

  // ── Open ──
  const opened = parseSave(readRaw(SAVE_KEY))
  switch (opened.kind) {
    case 'none':
      migrate()
      break
    case 'unreadable':
      aside('unreadable', opened.raw)
      problem = 'the save could not be read; a copy was kept aside and the game starts from the old settings'
      migrate()
      break
    case 'newer':
      state = 'newer-save'
      problem = `a newer build's save (v${opened.v}) is here; this page keeps changes for this visit only`
      migrate()
      dirty.clear()
      break
    case 'ok':
      for (const [name, e] of opened.bad) aside(`record ${name}`, JSON.stringify(e))
      adopt(opened.blob.records, false)
      migrate()
      if (opened.bad.length) problem = `${opened.bad.length} saved record(s) could not be read and were kept aside`
      break
    default: { const _: never = opened; throw new Error(`unknown read ${String(_)}`) }
  }

  const flush = (): boolean => {
    if (timer !== null) { clearTimer(timer); timer = null }
    if (state === 'newer-save' || !storage) return false
    const disk = parseSave(readRaw(SAVE_KEY))
    let records: Record<string, Stored>
    switch (disk.kind) {
      // Nothing there, or nothing readable: this tab's whole view is written back, not only its own changes.
      case 'none': records = {}; for (const name of mem.keys()) dirty.add(name); break
      case 'unreadable': aside('unreadable', disk.raw); records = {}; for (const name of mem.keys()) dirty.add(name); break
      case 'newer':
        // A newer build wrote while this page was open: its save stands, and this page stops writing.
        state = 'newer-save'
        problem = `a newer build's save (v${disk.v}) was written; this page keeps changes for this visit only`
        return false
      case 'ok':
        for (const [name, e] of disk.bad) aside(`record ${name}`, JSON.stringify(e))
        records = disk.blob.records
        break
      default: { const _: never = disk; throw new Error(`unknown read ${String(_)}`) }
    }
    // Another tab's newer records come in; this tab's newer ones go out.
    adopt(records, true)
    if (!dirty.size && disk.kind === 'ok' && !disk.bad.length) return true
    for (const name of dirty) { const e = mem.get(name); if (e) records[name] = e }
    try {
      storage.setItem(SAVE_KEY, JSON.stringify({ v: SAVE_VERSION, records } satisfies Blob))
      dirty.clear()
      if (state === 'this-visit') state = 'kept'
      return true
    } catch {
      // No room, or storage went away: keep the writes in memory and try again at the next flush.
      state = 'this-visit'
      problem = 'the save could not be written (no room in this browser\'s storage?)'
      return false
    }
  }

  const schedule = () => {
    if (timer === null && state !== 'newer-save' && storage) timer = setTimer(() => { timer = null; flush() }, flushMs)
  }
  const write = (name: string, e: Stored) => {
    // Never behind what this tab has seen: a clock that steps back must not lose to an older write.
    const prev = mem.get(name)
    if (prev && e.at <= prev.at) e = { ...e, at: prev.at + 1 }
    mem.set(name, e)
    dirty.add(name)
    schedule()
  }

  const prefs: PrefStorage = {
    reconcile(k, merge) { mergers.set(PREF + k, merge) },
    getItem(k) {
      if (!isPref(k)) throw new Error(`save.prefs: "${k}" is not a kept setting (add it to PREFS in save.ts)`)
      const e = mem.get(PREF + k)
      return e && 'value' in e ? (e.value as string) : null
    },
    setItem(k, v) {
      if (!isPref(k)) throw new Error(`save.prefs: "${k}" is not a kept setting (add it to PREFS in save.ts)`)
      const e = mem.get(PREF + k)
      if (e && 'value' in e && e.value === String(v)) return
      write(PREF + k, { at: now(), value: String(v) })
    },
    removeItem(k) {
      if (!isPref(k)) throw new Error(`save.prefs: "${k}" is not a kept setting (add it to PREFS in save.ts)`)
      const e = mem.get(PREF + k)
      if (!e || 'gone' in e) return
      write(PREF + k, { at: now(), gone: true })
    },
  }

  const onStorage = (ev: Event) => {
    const e = ev as StorageEvent
    if (e.key !== SAVE_KEY && e.key !== null) return
    if (e.key === null) return // storage.clear() elsewhere: what this tab holds is written back at its next flush
    const read = parseSave(e.newValue)
    if (read.kind === 'ok') {
      adopt(read.blob.records, true)
      // Two tabs that flushed at the same moment: whichever wrote second carried the other's older view. Anything
      // this tab holds newer than what was written goes out again at its next flush.
      for (const [name, mine] of mem) {
        const theirs = read.blob.records[name]
        if (!theirs || compareRecords(name, mine, theirs) > 0) { dirty.add(name); schedule() }
      }
    }
    else if (read.kind === 'newer') { state = 'newer-save'; problem = `a newer build's save (v${read.v}) was written; this page keeps changes for this visit only` }
  }
  const onHide = () => { if (o.document?.visibilityState === undefined || o.document.visibilityState === 'hidden') flush() }
  const onPageHide = () => { flush() }
  o.window?.addEventListener('storage', onStorage)
  o.window?.addEventListener('pagehide', onPageHide)
  o.document?.addEventListener('visibilitychange', onHide)
  // Migration and records put aside are written at once, so the old keys are read only this once.
  if (dirty.size || (opened.kind === 'ok' && opened.bad.length)) flush()

  return {
    get(name) {
      const e = mem.get(name)
      return e && 'value' in e ? (mapResprays(name, e.value, readRespray) as Records[typeof name]) : null
    },
    collection() {
      // Only Auto Stores writes the purchased list. A concurrent grant cannot erase a paid car or its paint.
      const cars = this.get('owned')?.cars ?? []
      const model = this.get('driver')?.starter
      if (!model || cars.some(c => c.model === model)) return cars
      return [...cars, { model, respray: starterCar(model).respray, bought: mem.get('driver')!.at }]
    },
    set(name, value) {
      if (!CHECKS[name](value)) throw new Error(`save.set: the ${name} record is not well formed`)
      // A copy: a caller that changes its object later does not change what is saved.
      write(name, { at: now(), value: JSON.parse(JSON.stringify(mapResprays(name, value, keepRespray))) })
    },
    clear(name) {
      const e = mem.get(name)
      if (!e || 'gone' in e) return
      write(name, { at: now(), gone: true })
    },
    watch(name, fn) {
      let set = watchers.get(name)
      if (!set) watchers.set(name, set = new Set())
      const f = fn as (v: unknown) => void
      set.add(f)
      return () => { set.delete(f) }
    },
    prefs,
    flush,
    get state() { return state },
    get problem() { return problem },
    close() {
      flush()
      o.window?.removeEventListener('storage', onStorage)
      o.window?.removeEventListener('pagehide', onPageHide)
      o.document?.removeEventListener('visibilitychange', onHide)
      storage = null
    },
  }
}

const pageStorage = (): StorageLike | null => {
  try {
    const s = (globalThis as { localStorage?: Storage }).localStorage
    if (!s) return null
    // Safari's private mode once had a localStorage that threw on every write; a store that cannot write keeps this visit only.
    s.setItem('voxelwright.save.can', '1'); s.removeItem('voxelwright.save.can')
    return s
  } catch { return null }
}

/** Something that can be listened to, else null (a stand-in document in a check, a worker). */
const listens = <T>(x: T | undefined): (T & Listens) | null =>
  x && typeof (x as Partial<Listens>).addEventListener === 'function' && typeof (x as Partial<Listens>).removeEventListener === 'function' ? x as T & Listens : null

/**
 * The page's save. In a worker or in Node it keeps nothing (there is no localStorage) and nothing throws; a save that
 * cannot open at all (a bug here) never stops the page: it plays on with a store that keeps this visit only.
 */
export const save: Save = (() => {
  try {
    return openSave({
      storage: typeof window === 'undefined' ? null : pageStorage(),
      window: typeof window === 'undefined' ? null : listens(window),
      document: typeof document === 'undefined' ? null : listens(document),
    })
  } catch (e) {
    console.error('save: could not open; this visit is not kept', e)
    return openSave({ storage: null })
  }
})()
