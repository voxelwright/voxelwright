// A world's server, by its address (#220): how the maker (make/maker.ts) asks it what is where (`/world/at`,
// `/world/look`, `/world/tops`), what is made in it (`/world/things`), has it keep a living thing's look
// (`/world/fine`), and sends it a thing as one edit (`POST /world/ask`), which the world takes whole or refuses whole.
// The one place where a world is an address: make.mjs, helper.mjs, the checks and a page in a lobby (page/maker.ts,
// over the door's `fetch`) hand the maker `served(address)`. Nothing here is on the server, and nothing here is Node's.
import { beside, edit, samples } from './place.ts'
import type { Someone } from '../page/link.ts'
import type { FineKept } from '../page/living/types.ts'

/** A place in the world's cells: x, y, z. */
export type At = readonly number[]
/** What `/world/at` says of a cell. */
export interface CellAt { kind: number; material: number; colour: number; rubble: boolean; ground: number }
/** What `/world/tops` says: the first thing down every column, a row of x for each z. */
export interface Tops { high: number[]; material: number[] }
/** What `/world/look` says: the first cell along the way that is not air, or no place where there is none. */
export interface Looked { at: [number, number, number] | null; kind: number; far: number }
/** The record a sent thing is kept by. `controls`: it lives. */
export type SentThing = { id: string; controls?: unknown; [key: string]: unknown }
/** How a send is to be made (`send`). */
export interface SendHow {
  kind?: number; thing?: SentThing; gone?: string; replaces?: string
  fine?: { grain: number; rows: number[][] }
  wait?: number; settle?: number
  pause?: (ms: number) => Promise<unknown>
  post?: typeof fetch; get?: typeof fetch
}
/** What came of a send, and why where it is not there. */
export interface Sent { state: 'there' | 'fell' | 'not there' | 'unknown'; why?: string }
/** What the world answers a send with `wait`: whether it was laid, how many pieces that left unheld, whether what lives does. */
interface Laid { laid?: unknown; loose?: number; alive?: boolean }
/** A part of a living thing's look, to be kept by a world. */
export interface LookPart { size: [number, number, number]; per: number; low: [number, number, number]; kinds: Uint16Array<ArrayBuffer> }

const no: (why: string) => never = (why: string) => { throw new Error(why) }
const json = async (res: Response) => { if (!res.ok) throw new Error(`the world said ${res.status}: ${(await res.text()).slice(0, 120)}`); return res.json() }
/**
 * A question of the world, asked again while it says to wait (429): a world, or a door in front of it (door.mjs),
 * gives each asker so many a second. A question that is refused is never taken for an answer.
 */
async function asked(url: string, f = fetch): Promise<unknown> {
  for (let tries = 0; ; tries++) {
    const res = await f(url)
    if (res.status !== 429 || tries === 40) return json(res)
    await new Promise((r) => setTimeout(r, 300))
  }
}
export const at = (world: string, [x, y, z]: At, f = fetch) => asked(`${world}/world/at?x=${x}&y=${y}&z=${z}`, f) as Promise<CellAt> // the world's server's own answer, taken as it says it (serve/world-host.mjs), as `tops` and `look` are
/** The first thing down every column of a rectangle, looked for from height `y`: { high, material }, a row of x for each z. */
export const tops = (world: string, [x0, z0, x1, z1]: readonly number[], y: number, f = fetch) => asked(`${world}/world/tops?x0=${x0}&z0=${z0}&x1=${x1}&z1=${z1}&y=${y}`, f) as Promise<Tops>
export const look = (world: string, [x, y, z]: At, [dx, dy, dz]: At, f = fetch) => asked(`${world}/world/look?x=${x}&y=${y}&z=${z}&dx=${dx}&dy=${dy}&dz=${dz}`, f) as Promise<Looked>

/** Many questions, a few at a time (fewer than a door lets one asker have under way: door.mjs `INFLIGHT_MOST`). */
async function all<T, R>(items: readonly T[], ask: (item: T) => Promise<R>, together = 6) {
  const out = new Array<R>(items.length)
  let next = 0
  await Promise.all(Array.from({ length: together }, async () => { while (next < items.length) { const i = next++; out[i] = await ask(items[i]) } }))
  return out
}

/** How many of the sampled cells are what they should be. */
export async function counted(world: string, cells: readonly (readonly number[])[], kind: number | undefined, f = fetch) {
  const found = await all(cells, (c) => at(world, c, f))
  // A cell asked after as -1 is one that only has to hold something (a cell of finer cells has no one kind).
  return found.filter((f, i) => { const want = kind ?? cells[i][3]; return want === -1 ? f.material !== 0 : f.kind === want }).length
}

/**
 * Sends the thing: one ask. Resolves to 'there' once the world's own cells are the thing's and stay so, 'fell'
 * if they were and then were not, 'not there' if they never were, and 'unknown' if the world could not be asked.
 * `gone`: the id of a made thing to take out, cells and record on one ask: the world empties the cells it keeps for it (`made` only says where to ask after them).
 * `replaces`: the id of a made thing this one is sent in place of: it is taken out on the same ask, which the world does whole or refuses whole.
 * `post` sends it and `get` asks after it (both `fetch` unless said: a page in a lobby gives the door's).
 * It never sends twice: after a send whose answer was lost it asks the world what is there, and says.
 */
export async function send(world: string, made: number[][], by: string, { kind, thing, gone, replaces, fine, wait = 5000, settle = 1500, pause = (ms: number) => new Promise((r) => setTimeout(r, ms)), post = fetch, get = fetch }: SendHow = {}): Promise<Sent> {
  const ask = (cells: number[][]) => counted(world, cells, kind, get)
  // A thing of finer cells (`fine`: { grain, rows }) is sent as those rows; `made` is then its stand-in in the
  // world's cells, which says where to ask after it: a cell of the world that holds any of it is no longer air.
  const cells = samples(made).map((c: number[]) => (fine ? [c[0], c[1], c[2], kind === 0 ? 0 : -1] : c))
  let sent = 'lost', laid: Laid | null = null
  try {
    // Cells are sent with `wait`: the world answers once it has laid them, with how many pieces they left unheld.
    const res = await post(`${world}/world/ask`, { method: 'POST', body: JSON.stringify(gone ? { by, gone, release: beside(made), wait: true } : { by, edit: fine ? edit(fine.rows, kind, fine.grain) : edit(made, kind), release: beside(made), thing, ...(replaces ? { gone: replaces } : {}), wait: true }) })
    if (res.status !== 202) return { state: 'not there', why: `the world refused it (${res.status}): ${(await res.text()).slice(0, 160)}` }
    sent = 'taken'
    // (The world's own answer, taken as it says it.)
    try { const said = await res.json() as Laid; if (said.laid) laid = said } catch { /* said nothing more */ }
  } catch { /* the answer was lost: whether the ask arrived is not known, so the world is asked */ }
  try {
    // Taken out: the world emptied the very rows it kept for the thing, and says it has (a cell of it that lay in the
    // land is the land again, so its cells are not looked at).
    if (gone && laid) return { state: 'there' }
    // A living thing (make/alive.ts): its cells leave the world as it is brought to life, so they are not looked
    // for. The world says whether it lives.
    if (thing?.controls) return laid ? (laid.alive ? { state: 'there' } : { state: 'not there', why: 'the world could not bring it to life' }) : { state: 'unknown', why: sent === 'lost' ? 'the world could not be reached when it was sent' : 'the world did not say whether it lives' }
    // Pieces came loose somewhere round it (they may be its own or not): it is watched as before, until it settles.
    // Laid, and nothing came loose: it stands as it was put, and one look at its cells says the world took all of it
    // (a sector that holds too many finer cells takes none of them). Nothing is waited for.
    if (laid?.loose === 0) {
      const seen = await ask(cells)
      if (seen === cells.length) return { state: 'there' }
    }
    let seen = 0
    for (const began = Date.now(); Date.now() - began < wait;) {
      seen = await ask(cells)
      if (seen === cells.length) break
      await pause(250)
    }
    if (seen < cells.length) return { state: 'not there', why: sent === 'lost' ? 'the world could not be reached when it was sent, and it is not there' : `only ${seen} of ${cells.length} cells asked after are there` }
    // Whatever was going to come loose has by now.
    await pause(settle)
    const stayed = await ask(cells)
    return stayed === cells.length ? { state: 'there' } : { state: 'fell', why: `${cells.length - stayed} of ${cells.length} cells asked after came loose` }
  } catch (e) {
    return { state: 'unknown', why: `the world stopped answering after it was sent (${(e as Error).message}): look before making it again` }
  }
}

/**
 * Who is in the world now and where: every page there says where its eye is a few times a second (`/world/here`),
 * and the world's stream carries it. Listens for `ms` and returns the last word from each who is still there:
 * { by, name, at (their feet), yaw, seat (true for an agent's body, which is not a page) }.
 */
export async function people(world: string, ms = 1500) {
  const stop = new AbortController(), seen = new Map<string, Someone>()
  const timer = setTimeout(() => stop.abort(), ms)
  try {
    // From past the end of what is kept: only what happens from now.
    const res = await fetch(`${world}/world/stream?from=2147483647`, { signal: stop.signal })
    let bytes = Buffer.alloc(0)
    for await (const chunk of res.body!) {
      bytes = Buffer.concat([bytes, chunk])
      let i = 0
      for (; i + 12 <= bytes.length && i + 12 + bytes.readUInt32LE(i + 8) <= bytes.length; i += 12 + bytes.readUInt32LE(i + 8)) {
        if (bytes.readUInt32LE(i) !== 5) continue
        try { const who = JSON.parse(bytes.subarray(i + 12, i + 12 + bytes.readUInt32LE(i + 8)).toString('utf8')); if (who.gone) seen.delete(who.by); else seen.set(who.by, who) } catch { /* not for us */ }
      }
      bytes = bytes.subarray(i)
    }
  } catch { /* the listening was ended */ }
  clearTimeout(timer)
  return [...seen.values()]
}
/** How high over their feet someone's eyes are, in cells (the page's own figure: page/main.ts). */
const EYES = 17
/** The look of someone in the world: from their eyes, the way they face, a little down. The world says where their feet are and which way they face, not how high they look. */
export const gaze = (who: { at: number[]; yaw: number }) => ({ from: [Math.round(who.at[0]), Math.round(who.at[1]) + EYES, Math.round(who.at[2])], toward: [Math.sin(who.yaw) * 0.97, -0.24, -Math.cos(who.yaw) * 0.97] })

/** A look's cells as the world names them: the sha256 of their bytes. Worked out once for each part. */
const shas = new WeakMap<Uint16Array, Promise<string>>()
const bytesOf = (kinds: Uint16Array<ArrayBuffer>) => new Uint8Array(kinds.buffer, kinds.byteOffset, kinds.byteLength)
const shaOf = (kinds: Uint16Array<ArrayBuffer>) => { if (!shas.has(kinds)) shas.set(kinds, crypto.subtle.digest('SHA-256', bytesOf(kinds)).then((d) => [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join(''))); return shas.get(kinds)! }

/** What a world is known to keep already, by `world sha`: asked once each, so a second car of a kind sends nothing. */
/** What each world is known to keep, or is being sent now: a look is asked after and sent once, however many ask at once (a ghost asks at every key). */
const known = new Map<string, Promise<void>>()
/**
 * Has the world keep each part of a look (`POST /world/fine`, which answers by the sha256 of the cells), unless it
 * says it has it already (`HEAD /world/fine/<sha>`). Resolves to what the record's `controls.fine` says, or throws
 * with why: a look that could not be kept is not made at all.
 */
export async function keepLook(world: string, look: LookPart[], { post = fetch }: { post?: typeof fetch } = {}): Promise<FineKept[]> {
  return Promise.all(look.map(async (part) => {
    const p = { ...part, sha: await shaOf(part.kinds) }, key = `${world} ${p.sha}`
    if (!known.has(key)) {
      const sent = (async () => {
        const there = await post(`${world}/world/fine/${p.sha}`, { method: 'HEAD' }).then((r) => r.ok, () => false)
        if (there) return
        const r = await post(`${world}/world/fine`, { method: 'POST', body: bytesOf(p.kinds) }).catch((e: Error) => ({ ok: false, status: 0, text: async () => e.message }))
        if (!r.ok) no(`the world would not keep its look (${r.status}): ${(await r.text()).slice(0, 120)}`)
        const said = await (r as Response).json() as { kept?: string } // `no` above has thrown for the stand-in of a lost send
        if (said.kept !== p.sha) no('the world kept its look under another name')
      })()
      known.set(key, sent)
      // One that failed is asked after again the next time.
      sent.catch(() => known.delete(key))
    }
    await known.get(key)
    return { size: p.size, per: p.per, low: p.low, kept: p.sha }
  }))
}

/**
 * The world at `address` as the maker takes a world (make/maker.ts `World`): every question is asked of its server.
 * `address` names it in the journal, so `undo` finds what was made there. `f` is how it is asked: a page in a lobby
 * gives the door's `fetch` (page/door.ts), and `address` is then '' (the door takes paths) and `name` what the journal calls it.
 */
export function served(address: string, f = fetch, name: string | null = null) {
  const world = String(address).replace(/\/$/, '')
  return {
    address: name ?? world,
    at: (c: At) => at(world, c, f),
    tops: (rect: readonly number[], y: number) => tops(world, rect, y, f),
    look: (from: At, toward: At) => look(world, from, toward, f),
    things: () => asked(`${world}/world/things`, f),
    async thing(id: string) { const r = await f(`${world}/world/things?id=${encodeURIComponent(id)}`); return r.ok ? r.json() : null },
    send: (made: number[][], by: string, how?: SendHow) => send(world, made, by, { post: f, get: f, ...how }),
    keepLook: (parts: LookPart[]) => keepLook(world, parts, { post: f }),
    async empty(rows: number[][][], by: string) { for (const part of rows) await f(`${world}/world/ask`, { method: 'POST', body: JSON.stringify({ by, edit: (edit as (made: number[][], kind?: number) => number[])(part), release: beside(part) }) }) }, // `edit` keeps the kind of each row when none is given, which its own parameters do not yet say (place.ts)
  }
}
