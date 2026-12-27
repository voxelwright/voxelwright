// Realms on the page (#264): the server keeps many worlds (serve.mjs "The realms"), and a page steps from the one
// it is in to another without being loaded again. The line to the world (link.ts) is made ready for the other
// while this one goes on, and then goes over at once: what this page holds of the old world is put away, the
// sectors that either world's edits reach are made again (world.ts `swap`), one arrives where the realm says and
// it looks as the realm says. Nothing here names a realm: each is data the server lists.
import { readSnapshotEdits, type Edit } from './edits.ts'
import type { Link, Realm } from './link.ts'
import { save } from './save.ts'

/** A realm as the server lists it. */
export interface Listed extends Realm { id: string; home: boolean; awake: boolean; pages: number; /** When it was made, ms since 1970 (0 if the server cannot say). */ made?: number }
/** Where the eye is and how it faces: metres and radians, as the page keeps it. */
export interface Pose { x: number; y: number; z: number; yaw: number; pitch: number }
/** How long a step took, ms from the asking: until the other realm's kept history had been read (`ready`: with the page still in the world it was in), until the picture was of it with the three nearest boxes whole (`near`), and until everything was made (`whole`). And how many sectors were made for it. */
export interface Stepped { id: string; ready: number; /** What the going over itself took: putting the old world away and hearing all that was held of the other. */ went: number; /** Until every box was whole over half its width: a picture of the place with nothing missing, drawn at worst at half its sharpness. */ shown: number; near: number; whole: number; sectors: number; edits: number }

export interface Realms {
  /** The realm this page is in. */
  readonly here: string
  /** The realm it was loaded in: where the helper that makes things was started for, if one was. */
  readonly first: string
  /** The realm the portal's key leads to from home: picked on the wheel, kept by this browser. Empty when none is. */
  selected: string
  /** Every realm the server keeps. */
  list(): Promise<Listed[]>
  /** Steps into a realm, by its id, with no loading of the page: to `at` if given, else where the realm says one arrives, else where this page began. `trade` is for a world that already holds the other realm's sectors (the portal): it is called to put them in place of this world's, and then none are made. `body` is where a person on foot is set down, when that is not where the eye is (the eye rides behind them). Resolves when everything there is made, with how long it took. */
  step(id: string, at?: Pose, trade?: () => void, body?: Pose): Promise<Stepped>
}

const HOME = 'home'
export const baseOf = (id: string) => (id === HOME ? '/world' : `/realm/${encodeURIComponent(id)}/world`)

export function realms(o: {
  far: Link
  /** Puts away what the page holds of the world it is leaving, and makes its sectors ready to be another's: called at the moment of the step. */
  leave(trade?: () => void): void
  /** Called when everything held of the other world has been said. */
  came(): void
  /** Puts the eye somewhere. */
  place(at: Pose, body?: Pose): void
  /** Called in place of `place` for where the page arrives as it is loaded straight into a realm, with what the realm says (a stranger's data in a lobby, #526): the page sets its person down itself. */
  land?(arrive: unknown): void
  /** Where a realm's arrival is, as a pose: its feet on the ground there, its eyes over them. */
  arrival(arrive: NonNullable<Realm['arrive']>): Pose
  /** Where this page began. */
  began: Pose
  /** How a realm looks, or undefined for the page's own look. */
  look(look: Realm['look']): void
  /** How the making of the world stands: whether every box is whole over half its width, whether the three nearest boxes are whole, whether everything is, how many sectors have been made so far, how many edits the world holds. */
  made(): { shown: boolean; near: boolean; whole: boolean; sectors: number; edits: number }
}): Realms {
  const at = /^\/realm\/([^/]+)\/world$/.exec(o.far.base)
  const first = at ? decodeURIComponent(at[1]) : HOME
  let here = first, arrived = false, selected = ''
  try { selected = save.prefs.getItem('village.realm') ?? '' } catch { /* a page that may keep nothing */ }
  // What a realm says of how it looks is shown when it is first read and whenever someone changes it. A page loaded
  // straight into a realm arrives where the realm says, unless its address said where.
  o.far.onrealm = (realm) => {
    o.look(realm.look)
    if (!arrived && !new URLSearchParams(location.search).has('at')) { if (o.land) o.land(realm.arrive); else if (realm.arrive) o.place(o.arrival(realm.arrive)) }
    arrived = true
  }
  const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()))
  return {
    get here() { return here },
    get selected() { return selected },
    set selected(id: string) { selected = id; try { save.prefs.setItem('village.realm', id) } catch { /* the same */ } },
    first,
    // Through a door (#526) only an admin may read /realms, and a page can only be in home: anyone else gets an empty list.
    list: () => o.far.fetch('/realms').then((r) => (r.status === 403 ? { realms: [] } : r.json())).then((all: { realms: Listed[] }) => all.realms),
    async step(id, to, trade, body) {
      const began = performance.now(), before = o.made().sectors
      const destination = baseOf(id)
      const realm = await o.far.ready(destination)
      const ready = performance.now() - began
      // From here to the first picture nothing waits on anything: the page is in the other world when this returns.
      const entered = o.far.go(() => {
        arrived = true
        o.leave(trade)
      }, destination)
      if (!entered) throw new Error('Destination stream is no longer ready')
      o.came()
      here = id
      o.place(to ?? (realm.arrive ? o.arrival(realm.arrive) : o.began), body)
      // The address says where the page is, so that loaded again it is there.
      const url = new URL(location.href)
      url.searchParams.delete('shared'); url.searchParams.delete('realm'); url.searchParams.delete('at'); url.searchParams.delete('look')
      url.searchParams.set(id === HOME ? 'shared' : 'realm', id === HOME ? '1' : id)
      history.replaceState(null, '', url)
      const went = performance.now() - began - ready
      let near = 0, shown = 0
      // Two frames at the least: the first asks for what is wanted, and only then does "nothing is wanted" mean it is made.
      await frame(); await frame()
      for (;;) {
        const m = o.made()
        if (!shown && m.shown) shown = performance.now() - began
        if (!near && m.near) near = performance.now() - began
        if (m.whole) return { id, ready, went, shown: shown || performance.now() - began, near: near || performance.now() - began, whole: performance.now() - began, sectors: m.sectors - before, edits: m.edits }
        await frame()
      }
    },
  }
}

/** Distances in metres, durations in simulation seconds. The order of rules is significant. */
export type MiniGameRule =
  | { kind: 'risingLava' | 'risingFlood'; height: number; rate: number }
  | { kind: 'crumblingTrail'; spacing: number }
  | { kind: 'material'; material: number; bounce: number; friction: number }
  | { kind: 'timedScore'; interval: number; points: number }
  | { kind: 'extraction'; seconds: number; x: number; z: number; radius: number }

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected snapshot object')
  return value as Record<string, unknown>
}
function bounded(value: unknown, low: number, high: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < low || value > high) throw new RangeError('Snapshot value out of range')
  return value
}
export function readMiniGameRule(value: unknown): MiniGameRule {
  const r = record(value), kind = r.kind
  switch (kind) {
    case 'risingLava': case 'risingFlood': return { kind, height: bounded(r.height, -1e6, 1e6), rate: bounded(r.rate, 0, 100) }
    case 'crumblingTrail': return { kind, spacing: bounded(r.spacing, 0.1, 1000) }
    case 'material': {
      const material = bounded(r.material, 0, 255)
      if (!Number.isInteger(material)) throw new Error('Expected integer material')
      return { kind, material, bounce: bounded(r.bounce, 0, 2), friction: bounded(r.friction, 0, 4) }
    }
    case 'timedScore': return { kind, interval: bounded(r.interval, 0.01, 86400), points: bounded(r.points, -1e6, 1e6) }
    case 'extraction': return { kind, seconds: bounded(r.seconds, 0, 86400), x: bounded(r.x, -1e6, 1e6), z: bounded(r.z, -1e6, 1e6), radius: bounded(r.radius, 0.1, 1000) }
    default: throw new Error('Unknown mini-game rule')
  }
}

export interface WorldSnapshot {
  edits: readonly Edit[]
  look: string
  physics: { gravityScale: number; restitution: number; timeScale: number }
  rules: readonly MiniGameRule[]
  /** The release whose rebuilt buildings the edits were made in (bay.ts `buildingRelease`), or null in every other world. */
  buildingRelease: string | null
}
/** The release a snapshot names, or null where it names none. Anything else in its place is refused. */
function namedRelease(value: unknown): string | null {
  if (value === null) return null
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) throw new Error('Invalid snapshot building release')
  return value
}
/**
 * Refuses a snapshot made in another city than `here`, the page's own `buildingRelease` (#2580). Call it before anything
 * is changed: an edit holds plain cells, so in another city a sealed room covers a real one and a hole cuts solid wall.
 */
export function requireSameBuildings(snapshot: WorldSnapshot, here: string | null): void {
  if (snapshot.buildingRelease === here) return
  const city = (release: string | null) => (release ? `rebuilt buildings, release ${release.slice(0, 12)}` : 'the original buildings')
  throw new Error(`This snapshot is from a different city: it has ${city(snapshot.buildingRelease)}, and this one has ${city(here)}. Nothing was changed. Keep the link and open it in its own city.`)
}
function settings(value: unknown): Omit<WorldSnapshot, 'edits' | 'buildingRelease'> {
  const s = record(value), physics = record(s.physics)
  if (typeof s.look !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(s.look) || !Array.isArray(s.rules) || s.rules.length > 64)
    throw new Error('Invalid snapshot settings')
  return { look: s.look, physics: { gravityScale: bounded(physics.gravityScale, 0, 16), restitution: bounded(physics.restitution, 0, 2), timeScale: bounded(physics.timeScale, 0, 16) }, rules: s.rules.map(readMiniGameRule) }
}

// gzip carries its own length and CRC32 trailer. Bound both the wire payload and the expanded JSON.
const SNAPSHOT_BYTES = 8 << 20
async function collect(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = []
  let length = 0
  for (;;) {
    const part = await reader.read()
    if (part.done) break
    length += part.value.length
    if (length > SNAPSHOT_BYTES) { await reader.cancel(); throw new Error('Snapshot too large') }
    chunks.push(part.value)
  }
  const result = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length }
  return result
}
export async function encodeWorldSnapshot(snapshot: WorldSnapshot): Promise<string> {
  const wire = snapshot.edits.map(edit => [...edit.box, ...edit.words])
  readSnapshotEdits(wire)
  // Optional row indices keep v1 edit words and their validation unchanged.
  const shells: number[] = []
  snapshot.edits.forEach((edit, i) => { if (edit.walkInShell) shells.push(i) })
  // Version 2 is version 1 with the release beside it. A page that cannot compare releases refuses the version.
  const release = namedRelease(snapshot.buildingRelease ?? null)
  const json = new Blob([JSON.stringify({ ...settings(snapshot), edits: wire, walkInShells: shells.length ? shells : undefined, buildingRelease: release ?? undefined })])
  if (json.size > SNAPSHOT_BYTES) throw new Error('Snapshot too large')
  const bytes = await collect(json.stream().pipeThrough(new CompressionStream('gzip')).getReader())
  // The gzip modification time and OS header fields have no effect on the data.
  bytes.fill(0, 4, 8); bytes[9] = 255
  let binary = ''
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return (release ? 'v2.' : 'v1.') + btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}
export async function decodeWorldSnapshot(payload: string): Promise<WorldSnapshot> {
  if (payload.length > 3 + Math.ceil(SNAPSHOT_BYTES * 4 / 3) || !/^v[12]\.[A-Za-z0-9_-]+$/.test(payload)) throw new Error('Invalid snapshot payload or version')
  const binary = atob(payload.slice(3).replaceAll('-', '+').replaceAll('_', '/'))
  const bytes = Uint8Array.from(binary, c => c.charCodeAt(0))
  const json = await collect(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader())
  const data = record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(json)))
  const bound = payload.startsWith('v2.'), buildingRelease = bound ? namedRelease(data.buildingRelease) : null
  if (bound ? !buildingRelease : 'buildingRelease' in data) throw new Error('Invalid snapshot building release')
  if (!Array.isArray(data.edits)) throw new Error('Missing snapshot edits')
  const edits = readSnapshotEdits(data.edits)
  if (data.walkInShells !== undefined) {
    if (!Array.isArray(data.walkInShells) || data.walkInShells.length > edits.length) throw new Error('Invalid snapshot shells')
    let previous = -1
    for (const i of data.walkInShells) {
      if (!Number.isInteger(i) || i <= previous || i >= edits.length) throw new Error('Invalid snapshot shell index')
      edits[i].walkInShell = true
      previous = i
    }
  }
  return { ...settings(data), edits, buildingRelease }
}
export const snapshotHash = async (snapshot: WorldSnapshot) => '#world=' + await encodeWorldSnapshot(snapshot)
export function snapshotFromHash(hash: string) {
  return hash.startsWith('#world=') ? decodeWorldSnapshot(hash.slice(7)) : null
}

export interface SnapshotPortal { kind: 'world-snapshot'; payload: string }
export async function snapshotPortal(snapshot: WorldSnapshot): Promise<SnapshotPortal> {
  return { kind: 'world-snapshot', payload: await encodeWorldSnapshot(snapshot) }
}
export function readSnapshotPortal(value: unknown): Promise<WorldSnapshot> {
  const portal = record(value)
  if (portal.kind !== 'world-snapshot' || typeof portal.payload !== 'string') throw new Error('Invalid snapshot portal')
  return decodeWorldSnapshot(portal.payload)
}
