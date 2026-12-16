// The maker in the page (#526): a visitor exploring a realm the page runs alone (local.ts `making`) has a thing made
// with no helper and no world's server. The maker is the engine's own (make/maker.mjs, as make.mjs and the helper run
// it); what it asks of a world is answered here from this page's own, and what it sends is laid as the page lays its
// own edits (main.ts `lay`: the picture, the sectors and the mover all told). Fetched only once the visitor is in the
// realm and first uses the bar (ask.ts `later`); the shelf beside the page (sf/build.mjs `shelf/`) only then too.
//
// What is answered here, and how:
//   at, look, tops   this page's own core (main.ts `core`): every edit the page has made is in it. `tops` counts a
//                    living thing as standing over the ground under its body, as a world's process does.
//   stands           a fresh core that holds the city's tiles round the thing (bay.ts `need`) and nobody's edits: the
//                    world as its rules make it, as a world's server asks it of a core of the maker's own
//   send             laid at once; there if the page's core then has its cells, `fell` if they come loose within the
//                    settling time (what an edit leaves unheld is let fall by the mover, which takes it out of the
//                    world as the page's own cuts and blasts are). A living thing is brought to life by this page's
//                    own solver (living.ts `spawn`), its cells never laid.
//   things           this page's own records (things.ts), told as a world's echo would tell them
//
// Words nothing kept answers are made by the model another lane connects (`engine.making.model`), through the same
// pipeline as make.mjs `make`: the brief, the reply read leniently as data (make/form.mjs: nothing in it is run, and
// what is not the form's is left out), cells, what would fall taken off, placed, laid, a car brought to life. Only a
// wish the visitor typed (`Ask.typed`) reaches it, with a picture they gave. Not here: a reply that is a program
// (make/program.mjs runs in Node's box only), a link read for the model, drawing (make/drawn.mjs), a better one made
// behind (make/best.mjs), keeping what was made on a shelf, and bringing a made thing to life where it stands.
import type { Ask, Asker, Done, Guess, Stage, Target } from './ask.ts'
import type { Edit } from './edits.ts'
import type { Hud } from './hud.ts'
import type { Living, Making as Spawned, Thing as Alive } from './living.ts'
import type { Things } from './things.ts'
import { STREAM, applyPlacePacks, heroes, need, place } from './bay.ts'
import * as maker from '../make/maker.mjs'
import * as words from '../make/meant.mjs'
import * as seen from '../make/shown.mjs'
import * as cores from '../make/core.mjs'
import * as places from '../make/place.mjs'
import * as servedWorld from '../make/served.mjs'

type V3 = [number, number, number]
type Row = [number, number, number, number, number]
// The maker's modules are JavaScript, shared with Node: here they are given the types this file holds them to.
type Made = Record<string, unknown> & { state: Done['state'] | 'undone' | 'gone' | 'kept' | 'dry'; id?: string; name?: string; why?: string }
type Looks = { grain: number; low: V3; size: V3; faces: Uint32Array<ArrayBuffer> }
const make = maker.make as unknown as (o: object) => Promise<Made>, putHeld = maker.put as unknown as (o: object) => Promise<Made>, undoMade = maker.undo as unknown as (o: object) => Promise<Made>
const placing = maker.placing as unknown as (o: object) => Promise<{ origin?: V3; facing?: string; why?: string }>, keptThing = maker.kept as unknown as (entry: unknown) => Promise<unknown>
const meant = words.meant as unknown as (text: string, shelf: Entry[]) => { entry: Entry; sure: number } | null, recalled = words.recalled as unknown as (entry: unknown) => object
const shown = seen.shown as unknown as (thing: unknown, facing: string) => Looks, compiled = cores.compiled as unknown as (core: string) => Promise<WebAssembly.Module>
const served = servedWorld.served as unknown as (address: string, f: (path: string, init?: RequestInit) => Promise<Response>, name: string) => object
const beside = places.beside as unknown as (rows: Row[]) => V3, bounds = places.bounds as unknown as (rows: Row[]) => [V3, V3], editOf = places.edit as unknown as (rows: Row[], kind?: number, grain?: number) => number[], samples = places.samples as unknown as (rows: Row[]) => number[][]
const towards = places.towards as unknown as (spot: V3, eye: V3) => string, outOf = places.outOf as unknown as (facing: string) => [number, number]
/** Afternoon sun direction for San Francisco (sf/realm.json `air.sun`), used to steer wishes out of tall sign shadows into sunlit open space (#9). */
const SF_SUN: V3 = [-0.54006, 0.82279, 0.17708]
/** How high above a surface (cells = 10 cm) `pageMaker` checks for overhead obstructions such as rooftop signs, awnings, or bridges. */
const OVERHEAD_SCAN = 220
/** What the page lends the maker (main.ts, in the bar's wiring). */
export interface Seam {
  /** This page's own core: told of every edit it lays. */
  core: { world_kind(x: number, y: number, z: number): number; ground_at(x: number, z: number): number }
  /** Lays an edit as the page lays its own, asking the mover what it left unheld at `release`. False: the page would not take it (finer cells a box of the world will not hold). */
  lay(edit: Edit, release: V3): boolean | Promise<boolean>
  made: Things
  alive: Living
  /** Where the eye is and looks; and, on foot, where the visitor's own feet are: what they stand on is a place to make on (make/maker.mjs `ground`). */
  eye(): { eye: V3; toward: V3; feet?: V3 }
  by(): string
  hud: Hud
  /** The shelf's folder beside the page (sf/build.mjs writes it). */
  shelf: string
  /** The page's core, for the fresh one `stands` asks. */
  core_url: string
  /** Has the page's core hold the finest tiles round a place (bay.ts `underfoot`): what is asked of it there is the city, not water. */
  hold(x: number, z: number): Promise<unknown>
  /** The model another lane connects (`engine.making.model`), or null: nothing connected. Asked only for a wish the visitor typed. */
  model(): Model | null
  /**
   * A world on someone else's machine, joined through its door (#526): the maker asks it, and sends to it, in place of
   * this page's own (make/served.mjs `served` over the door's `fetch`). What is made there is told back by the world's
   * stream, as anyone's is. `may` asks the server, before anything is made, whether this page may make now: why not, or null.
   */
  lobby?: { fetch(path: string, init?: RequestInit): Promise<Response>; may(): Promise<string | null> }
}
/** A model as another lane hands it in: the brief, the wish and any picture, to its reply as text. Optional `ready` asks to connect before work begins. */
export type Model = ((q: { system: string; prompt: string; pictures: { type: string; data: string }[] }, tell?: (stage: Stage) => void) => Promise<{ text: string }>) & { ready?(ask: Ask): Promise<boolean> }
/** The most a reply may be, in characters: more than any form reply the maker reads (form.mjs, cells.mjs `RUNS_MOST`). */
const REPLY_MOST = 8 << 20
/** What the shelf's index says of each kept thing: what the word rule reads (make/meant.mjs `meant`). */
interface Entry { id: string; wish: string; words: string[]; name: string; apart: string; fields: string[] }
/** Words that take the last made thing out again. */
const UNDO = /^\s*(please\s+)?(undo|unmake|take (that|it) (back|out|away))\s*[.!]?\s*$/i
/** How long a thing laid must keep its cells before it is said to stand (ms): as a world's server waits (make/served.mjs `send`). */
const SETTLE = 1500

export interface PageMaker extends Asker {
  /** Takes the last thing made in this page out again. */
  unmake(): Promise<Done>
}

export function pageMaker(seam: Seam): PageMaker {
  const { core, made, alive } = seam
  // ── The shelf ──
  let shelf: Promise<Entry[]> | null = null
  const index = () => (shelf ??= fetch(`${seam.shelf}index.json`).then((r) => { if (!r.ok) throw new Error(`the shelf said ${r.status}`); return r.json() as Promise<Entry[]> }).then((all) => {
    // The bar offers what is kept to start from: words nothing kept answers would make nothing here.
    seam.hud.line.starters = all.filter((e) => e.apart === '').map((e) => e.wish).slice(0, 4)
    return all
  }).catch((e) => { shelf = null; throw e }))
  const records = new Map<string, Promise<Record<string, unknown>>>()
  const record = (id: string) => { if (!records.has(id)) records.set(id, fetch(`${seam.shelf}${id}.json`).then((r) => { if (!r.ok) throw new Error(`the shelf said ${r.status}`); return r.json() }).catch((e) => { records.delete(id); throw e })); return records.get(id)! }
  const things = new Map<string, Promise<unknown>>()
  const thingOf = (id: string) => { if (!things.has(id)) things.set(id, record(id).then((r) => keptThing(r)).catch((e) => { things.delete(id); throw e })); return things.get(id)! }

  // ── The world, as the maker asks it (make/maker.mjs `World`) ──
  const kind = (x: number, y: number, z: number) => core.world_kind(x, y, z)
  /** Whether `own.tops` treats overhead obstructions (elevated signs, beams, awnings) above `from` as taken. */
  let checkOverhead = true
  const surfaceAt = (x: number, z: number, fromY: number): { y: number; mat: number } | null => {
    for (let y = fromY; y >= fromY - 120; y--) {
      const k = kind(x, y, z)
      if (k) return { y, mat: k & 15 }
    }
    return null
  }
  const overheadAt = (x: number, y: number, z: number, startY = y + 18): number => {
    for (let oy = Math.max(y + 18, startY); oy <= y + OVERHEAD_SCAN; oy += 2) {
      if (kind(x, oy, z)) return oy
    }
    return 0
  }
  const sunlitAt = (x: number, y: number, z: number): boolean => {
    for (let t = 4; t <= 240; t += 3) {
      if (kind(Math.floor(x + SF_SUN[0] * t), Math.floor(y + 10 + SF_SUN[1] * t), Math.floor(z + SF_SUN[2] * t))) return false
    }
    return true
  }
  const clearFootprint = (cx: number, cy: number, cz: number, rx = 20, rz = rx): { ok: boolean; flat: boolean } => {
    const ys: number[] = []
    for (let dx = -rx; dx <= rx; dx += 4) for (let dz = -rz; dz <= rz; dz += 4) {
      const sf = surfaceAt(cx + dx, cz + dz, cy + 16)
      if (!sf || sf.mat === 5 || Math.abs(sf.y - cy) > 8) return { ok: false, flat: false }
      if (overheadAt(cx + dx, sf.y, cz + dz)) return { ok: false, flat: false }
      ys.push(sf.y)
    }
    ys.sort((a, b) => a - b)
    const med = ys[ys.length >> 1] ?? cy
    const maxY = ys[ys.length - 1] ?? cy
    return { ok: true, flat: maxY <= med + 1 }
  }
  /**
   * When the visitor looks under an overhang, into a rooftop sign's shadow, or at a sign/wall face (#9), steer the
   * placement ray onto nearby open, sunlit, level ground/roof within the camera's view. Leaves already-open sunlit
   * targets untouched.
   */
  const openToward = (from: { eye: V3; toward: V3; feet?: V3 }, size?: V3): V3 => {
    const { eye, toward, feet } = from
    const len = Math.hypot(toward[0], toward[1], toward[2]) || 1
    const fwd: V3 = [toward[0] / len, toward[1] / len, toward[2] / len]
    let hit: V3 | null = null
    for (let far = 2; far <= 600; far += 1) {
      const x = Math.floor(eye[0] + fwd[0] * far), y = Math.floor(eye[1] + fwd[1] * far), z = Math.floor(eye[2] + fwd[2] * far)
      if (kind(x, y, z)) { hit = [x, y, z]; break }
    }
    if (hit && (!feet || Math.abs(hit[1] - feet[1]) <= 12) && clearFootprint(hit[0], hit[1], hit[2], 20).ok && sunlitAt(hit[0], hit[1], hit[2])) {
      return toward
    }
    if (!feet) return toward
    const hlen = Math.hypot(fwd[0], fwd[2]) || 1
    const hf: [number, number] = [fwd[0] / hlen, fwd[2] / hlen]
    const hr: [number, number] = [-hf[1], hf[0]]
    const up: V3 = [fwd[1] * -hf[0], hlen, fwd[1] * -hf[1]]
    const tanH = Math.tan((58 * Math.PI) / 360)
    const halfW = size ? Math.ceil(size[0] / 2) + 2 : 18
    const halfD = size ? Math.ceil(size[2] / 2) + 2 : 20
    const shiftD = size ? Math.ceil(size[2] / 2) : 16
    let bestSun: { cx: number; cy: number; cz: number; score: number } | null = null
    let bestOpen: { cx: number; cy: number; cz: number; score: number } | null = null
    for (let far = 16; far <= 120; far += 6) {
      for (let deg = -85; deg <= 85; deg += 8) {
        const a = (deg * Math.PI) / 180
        const dx = hf[0] * Math.cos(a) + hr[0] * Math.sin(a)
        const dz = hf[1] * Math.cos(a) + hr[1] * Math.sin(a)
        const cx = Math.round(feet[0] + dx * far), cz = Math.round(feet[2] + dz * far)
        const sf = surfaceAt(cx, cz, feet[1] + 16)
        if (!sf || sf.mat === 5 || Math.abs(sf.y - feet[1]) > 10) continue
        // Account for `sited()` shifting the thing's centre away from the eye along its cardinal facing.
        const facing = towards([cx, sf.y, cz], eye)
        const [ox, oz] = outOf(facing)
        const across = facing === 'east' || facing === 'west'
        const rx = across ? halfD : halfW, rz = across ? halfW : halfD
        const mx = cx - ox * shiftD, mz = cz - oz * shiftD
        const msf = surfaceAt(mx, mz, sf.y + 12)
        if (!msf || msf.mat === 5 || Math.abs(msf.y - sf.y) > 8) continue
        const fp = clearFootprint(mx, msf.y, mz, rx, rz)
        if (!fp.ok) continue
        const vx = mx - eye[0], vy = msf.y + 8 - eye[1], vz = mz - eye[2]
        const depth = vx * fwd[0] + vy * fwd[1] + vz * fwd[2]
        if (depth < 18) continue
        const nx = (vx * hr[0] + vz * hr[1]) / (depth * tanH * 1.5)
        const ny = (vx * up[0] + vy * up[1] + vz * up[2]) / (depth * tanH)
        if (Math.abs(nx) > 0.85 || Math.abs(ny) > 0.85) continue
        let ringClear = 0
        for (let k = 0; k < 8; k++) {
          const ra = (k * Math.PI) / 4, rxp = Math.round(mx + Math.cos(ra) * 32), rzp = Math.round(mz + Math.sin(ra) * 32)
          const rsf = surfaceAt(rxp, rzp, msf.y + 12)
          if (rsf && rsf.mat !== 5 && Math.abs(rsf.y - msf.y) <= 8 && !overheadAt(rxp, rsf.y, rzp)) ringClear++
        }
        let sunCount = 0
        for (const [px, pz] of [[0, 0], [-14, 0], [14, 0], [0, -14], [0, 14]] as const) {
          if (sunlitAt(mx + px, msf.y, mz + pz)) sunCount++
        }
        const score = sunCount * 40 + (fp.flat ? 60 : 0) + ringClear * 8 - Math.hypot(nx * 1.2, ny) * 35 - Math.abs(far - 44) * 0.4
        if (sunCount >= 4 && (!bestSun || score > bestSun.score)) bestSun = { cx, cy: sf.y, cz, score }
        if (!bestOpen || score > bestOpen.score) bestOpen = { cx, cy: sf.y, cz, score }
      }
    }
    const chosen = bestSun ?? bestOpen
    return chosen ? [chosen.cx - eye[0], chosen.cy - eye[1], chosen.cz - eye[2]] : toward
  }
  const withoutOverhead = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = checkOverhead
    checkOverhead = false
    try { return await fn() } finally { checkOverhead = prev }
  }
  /** Living things made here, by their record's id; and the looks the maker kept for them, by the name `keepLook` gave. */
  const bodies = new Map<string, Alive>(), looks = new Map<string, Uint16Array>()
  let looked = 0
  const tell = (thing: Record<string, unknown>, rows: Row[], grain: number, by: string) => {
    const e = editOf(rows, undefined, grain)
    made.heard({ by, thing: { ...(thing as { id: string }), by, ...(grain > 1 ? { grain: grain as 4 | 8 } : {}) }, edit: e, box: boxOf(rows, grain) }, true)
  }
  const takeOut = async (id: string) => {
    const t = made.all.get(id)
    if (!t) return false
    const body = bodies.get(id)
    if (body) { alive.vanish(body); bodies.delete(id) } else {
      const g = t.grain ?? 1, rows: Row[] = []
      for (let i = 0; i + 4 < t.cells.length; i += 5) rows.push([t.cells[i], t.cells[i + 1], t.cells[i + 2], t.cells[i + 3], 0])
      const coarse = g === 1 ? rows : rows.map((r) => [Math.floor(r[0] / g), Math.floor((r[1] - 1) / g) + 1, Math.floor(r[2] / g), Math.floor(r[3] / g), 0] as Row)
      if (!await seam.lay({ words: Int32Array.from(editOf(rows, 0, g)), box: boxOf(rows, g) }, beside(coarse))) return false
    }
    made.heard({ by: '', gone: id }, true)
    return true
  }
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const own = {
    address: 'this page',
    async at([x, y, z]: V3) { const k = kind(x, y, z); return { kind: k, material: k & 15, ground: core.ground_at(x, z) } },
    /** The first cell along a line that is not air, within 800 cells (as a world's process looks: world.mjs `look`). */
    async look(from: V3, to: V3) {
      const long = Math.hypot(...to) || 1
      let last: number[] = []
      for (let far = 0; far <= 800; far += 0.5) {
        const c = from.map((v, a) => Math.floor(v + (to[a] / long) * far)) as V3
        if (c.every((v, a) => v === last[a])) continue
        last = c
        const k = kind(c[0], c[1], c[2])
        if (k) return { at: c, kind: k, material: k & 15, far: Math.round(far) }
      }
      return { at: null, kind: 0, material: 0, far: 800 }
    },
    async tops([x0, z0, x1, z1]: [number, number, number, number], from: number) {
      const high: (number | null)[] = [], material: number[] = []
      // A living thing's cells are not in the world while it lives: where its body is now stands in for them.
      const near = alive.things.flatMap((t) => { const w = alive.where(t); if (!w) return []; const reach = Math.hypot(t.size[0], t.size[2]) / 2 + 1; return w.at[0] + reach >= x0 && w.at[0] - reach <= x1 && w.at[2] + reach >= z0 && w.at[2] - reach <= z1 ? [{ at: w.at, reach, top: w.at[1] + t.size[1] / 2 }] : [] })
      for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) {
        let y = from, k = 0
        for (; y > from - 400 && !(k = kind(x, y, z)); y--);
        if (k && checkOverhead) {
          const oh = overheadAt(x, y, z, from + 1)
          if (oh) { y = oh; k = 1 }
        }
        for (const b of near) if (Math.hypot(x + 0.5 - b.at[0], z + 0.5 - b.at[2]) <= b.reach && b.top > (k ? y : -Infinity)) { y = Math.min(Math.floor(b.top), from); k = 1 }
        high.push(k ? y : null); material.push(k & 15)
      }
      return { high, material }
    },
    async things() { return [...made.all.values()].map(({ cells, ...rest }) => rest) },
    async thing(id: string) { const t = made.all.get(id); return t ? { ...t, cells: [...t.cells], ridden: !!bodies.get(id) && alive.riding === bodies.get(id) } : null },
    /** A look is not sent anywhere: it is kept here, under a name of this page's, for the living thing it is on. */
    async keepLook(parts: { size: V3; per: number; low: V3; kinds: Uint16Array }[]) { return parts.map((p) => { const kept = `look-${++looked}`; looks.set(kept, p.kinds); return { size: p.size, per: p.per, low: p.low, kept } }) },
    async empty(edits: Row[][]) { for (const rows of edits) await seam.lay({ words: Int32Array.from(editOf(rows)), box: boxOf(rows, 1) }, beside(rows)) },
    async send(rows: Row[], by: string, { kind: as, thing, gone, replaces, fine, settle = SETTLE }: { kind?: number; thing?: Record<string, unknown> & { id: string; name: string; controls?: Record<string, unknown> }; gone?: string; replaces?: string; fine?: { grain: number; rows: Row[] }; settle?: number } = {}) {
      if (gone) return await takeOut(gone) ? { state: 'there' } : { state: 'not there', why: 'nothing of that id is made here (409)' }
      if (replaces) await takeOut(replaces)
      // A living thing: brought to life by this page's own solver, from its body's cells where they would be laid.
      const controls = thing?.controls as { scheme?: string; motor?: unknown; seats?: V3[]; eye?: V3; fine?: { size: V3; per: number; low: V3; kept: string }[] } | undefined
      if (thing && controls?.motor) {
        const g = grid(rows)
        if (!g) return { state: 'not there', why: 'a living body is at most 96 cells along a side' }
        const making = { name: thing.name, cells: g.cells, size: g.size, low: g.low, motor: controls.motor, controls: controls.scheme ?? 'drive', ...(controls.seats ? { seats: controls.seats } : {}), ...(controls.eye ? { eye: controls.eye } : {}), fine: (controls.fine ?? []).flatMap((f) => { const cells = looks.get(f.kept); return cells ? [{ size: f.size, per: f.per, low: f.low, cells }] : [] }) } as unknown as Spawned
        // (A throw is answered as not there, so the journal says so and `undo` never takes it for the last thing made.)
        const body = await alive.spawn(making).catch(() => null)
        if (!body?.id) return { state: 'not there', why: 'this page could not bring it to life' }
        body.ref = thing.id
        bodies.set(thing.id, body)
        tell(thing, rows, 1, by)
        return { state: 'there' }
      }
      const laid = fine ? fine.rows : rows, grain = fine?.grain ?? 1
      let took = false
      // (A throw part way may have laid some of it: as a world that stopped answering, `unknown`, which undo still takes out.)
      try { took = await seam.lay({ words: Int32Array.from(editOf(laid, as, grain)), box: boxOf(laid, grain) }, beside(rows)) } catch (e) { return { state: 'unknown', why: `this page could not finish laying it (${(e as Error).message})` } }
      if (!took) return { state: 'not there', why: 'this page refused it: a box of the world 6.4 m a side would hold too many finer cells' }
      if (thing) tell(thing, laid, grain, by)
      // As a world's server tells: its cells are there, and still there once whatever was going to come loose has.
      const cells = samples(rows).map((c) => (fine ? [c[0], c[1], c[2], as === 0 ? 0 : -1] : c))
      const seen = () => cells.filter(([x, y, z, want]: number[]) => { const k = kind(x, y, z); const w = as ?? want; return w === -1 ? k !== 0 : k === w }).length
      if (seen() < cells.length) return { state: 'not there', why: `only ${seen()} of ${cells.length} cells asked after are there` }
      await pause(settle)
      const stayed = seen()
      return stayed === cells.length ? { state: 'there' } : { state: 'fell', why: `${cells.length - stayed} of ${cells.length} cells asked after came loose` }
    },
  }
  const world = seam.lobby ? served('', seam.lobby.fetch, 'lobby') : own

  // ── Would it stand: a fresh core with the city's tiles round it, and nobody's edits ──
  const fresh = async (rows: Row[]) => {
    const c = new WebAssembly.Instance(await compiled(seam.core_url), {}).exports as unknown as { bay_begin(): void; bay_hero(sort: number, x: number, z: number, foot: number, turn: number): number }
    if (STREAM) c.bay_begin()
    await applyPlacePacks(c)
    for (const h of await heroes()) { if (h.only === 'night') continue; const at = place(h.at[0], h.at[1]), toward = place(h.toward[0], h.toward[1]); c.bay_hero(h.sort, Math.round(at.x), Math.round(at.z), Math.round(h.foot * 10), Math.round(Math.atan2(toward.z - at.z, toward.x - at.x) * 1e6)) }
    const [lo, hi] = bounds(rows)
    // Tiles that did not come would be judged as water: nothing would stand, and the model would be asked again for nothing.
    // As a place that will not take it (`place`): a thing made is held for the asker to put somewhere, not thrown away.
    if (!(await need(c, lo[0] - 64, lo[2] - 64, hi[0] + 65, hi[2] + 65, 1))) throw Object.assign(new Error('the city round it could not be loaded'), { place: true })
    return c
  }

  // ── Writing down: in this page, for as long as it is open ──
  const lines: Record<string, unknown>[] = []
  const journal = { note: async (line: Record<string, unknown>) => { lines.push({ at: new Date().toISOString(), ...line }) }, lines: async () => lines }

  /** Where an ask goes: what it aims at, from where the eye was when it was asked. */
  const where = (target: Target | undefined, from: { eye: V3; toward: V3; feet?: V3 }, size?: V3) => {
    const point = target && 'point' in target ? target.point : target && 'box' in target ? [(target.box[0] + target.box[3]) / 2, target.box[1], (target.box[2] + target.box[5]) / 2] : null
    const toward = point ? point.map((v, a) => v - from.eye[a]) as V3 : openToward(from, size)
    return { from: from.eye, toward: Math.hypot(...toward) > 0 ? toward : from.toward, ...(from.feet ? { feet: from.feet } : {}) }
  }
  /** Things made that no place would take, kept a while for the asker to say where. */
  const holds = new Map<string, unknown>(), asked = new WeakMap<Done, { eye: V3; toward: V3 }>()
  let tokens = 0
  const ended = (r: Made): Done => {
    let held: string | undefined
    if (r.state === 'held') { held = `held-${++tokens}`; holds.set(held, r.hold); if (holds.size > 8) holds.delete(holds.keys().next().value!) }
    return { stage: 'done', state: r.state === 'there' || r.state === 'fell' || r.state === 'not there' || r.state === 'unknown' || r.state === 'held' ? r.state : 'refused', why: r.why as string | undefined, id: r.id as string | undefined, name: r.name as string | undefined, at: r.origin as V3 | undefined, size: r.size as V3 | undefined, ms: r.ms as number | undefined, tries: r.tries as number | undefined, moved: r.moved as number | undefined, left: r.left as number | undefined, held }
  }
  const refused = (why: string): Done => ({ stage: 'done', state: 'refused', why })
  /** One thing at a time, in the order asked. */
  let last: Promise<unknown> = Promise.resolve(), busy = 0
  const turn = async (work: () => Promise<Done>, each: (stage: Stage) => void): Promise<Done> => {
    if (busy++) each({ stage: 'waiting', ahead: busy - 1 })
    const before = last
    let free!: () => void
    last = new Promise<void>((r) => { free = r })
    await before
    let done: Done
    try { done = await work() } catch (e) { console.info(`not made: ${(e as Error).message}`); done = refused('this page could not make it') } finally { free(); busy-- }
    each(done)
    return done
  }
  /** The connected model as the maker asks one: its reply is text, and only text, timed here. */
  const asking = (model: Model, tell: (stage: Stage) => void) => async (q: { system: string; prompt: string; pictures: { type: string; data: string }[] }) => {
    const began = performance.now(), got = await model({ system: q.system, prompt: q.prompt, pictures: q.pictures }, tell)
    if (typeof got?.text !== 'string') throw new Error('the model gave no text')
    return { text: got.text.slice(0, REPLY_MOST), model: 'the connected model', ms: Math.round(performance.now() - began), cost: 0 }
  }
  const said = (each: (stage: Stage) => void) => (_words: string, stage?: Stage) => { if (stage) each(stage) }
  const places = new Map<string, Promise<{ origin?: V3; facing?: string; why?: string }>>()
  const facesOf = new Map<string, Promise<Looks>>()
  const look = (id: string, facing: string) => { const key = `${id} ${facing}`; if (!facesOf.has(key)) facesOf.set(key, thingOf(id).then((t) => shown(t, facing))); return facesOf.get(key)! }

  const unmake = async (): Promise<Done> => {
    const r = await undoMade({ world, by: seam.by(), journal })
    if (r.state === 'undone') { seam.hud.notice(`${r.name}: taken out again`, 4000); return { stage: 'done', state: 'there', id: r.id, name: r.name } }
    return refused(r.state === 'refused' ? 'nothing made here is left to take out' : r.why ?? 'it could not be taken out')
  }

  const self: PageMaker = {
    aim: null,
    kept: null,
    known: true,
    get busy() { return busy },
    hello: async () => true,
    async guess(words) {
      const g = meant(words, (await index()).filter((e) => e.apart === ''))
      if (!g) return null
      const e = g.entry, thing = await thingOf(e.id), from = seam.eye()
      await seam.hold(from.eye[0], from.eye[2])
      const key = `${e.id} ${from.eye.join()} ${from.toward.map((v) => v.toFixed(2)).join()}`
      if (!places.has(key)) {
        const w = where(undefined, from, (thing as { size?: V3 } | null)?.size)
        places.set(key, placing({ world, where: w, thing }).then((r) => (r.origin || seam.lobby ? r : withoutOverhead(() => placing({ world, where: w, thing })))).catch((err: Error) => ({ why: err.message })))
        if (places.size > 64) places.delete(places.keys().next().value!)
      }
      const at = await places.get(key)!
      if (at.why || !at.origin || !at.facing) return { id: e.id, name: e.name, sure: g.sure }
      const s = await look(e.id, at.facing), origin = at.origin
      return { id: e.id, name: e.name, sure: g.sure, placed: { facing: at.facing, at: origin.map((v, a) => v + s.low[a] / s.grain) as V3, grain: s.grain, size: s.size } } satisfies Guess
    },
    async faces(id, facing) { try { return (await look(id, facing)).faces } catch { return null } },
    ask(ask: Ask, each = () => {}) {
      // Where the eye is and what is aimed at are as they were when it was asked, not when its turn comes.
      const from = seam.eye(), target = ask.target ?? self.aim?.()
      // The ghost the bar showed is told its words were sent (page/kept.ts keeps it until the thing stands): what is made
      // is what the words as they were sent mean, the one rule (make/meant.mjs), whether a ghost had shown or not.
      if (ask.wish && !ask.picture && !ask.link && !ask.fresh && !ask.hand) self.kept?.(ask.wish)
      return turn(async () => {
        if (ask.wish && UNDO.test(ask.wish)) return unmake()
        if (ask.link) return refused('a link is not read here')
        // In a lobby the server says first whether this page may make now (only admins build there, or too many made
        // this minute): if not, nothing is made and no model is asked.
        const not = await seam.lobby?.may()
        if (not) return refused(not)
        const shelf = (await index()).filter((e) => e.apart === (ask.hand ? 'hand' : ''))
        const entry = ask.wish && !ask.picture && !ask.fresh ? meant(ask.wish, shelf)?.entry : undefined
        let how = { wish: ask.wish ?? '', world, where: where(target, from), by: seam.by(), journal, core: fresh, say: said(each) }
        let r: Made
        if (entry) {
          each({ stage: 'known', name: entry.name })
          const [kept] = await Promise.all([record(entry.id), seam.hold(from.eye[0], from.eye[2])])
          const size = Array.isArray(kept.size) && kept.size.length === 3 ? (kept.size as V3) : undefined
          if (size) how = { ...how, where: where(target, from, size) }
          r = await make({ ...how, ...recalled(kept) })
        } else {
          // Nothing kept answers: the connected model, for what the visitor typed or gave themselves, and nothing else.
          const model = seam.model()
          if (!ask.typed) return refused('only what a visitor types is made new here')
          if (!model) return refused('nothing kept is called that, and making new things needs an AI connected')
          // Wait for a visitor to connect before placing, gathering or showing a "Making…" cue.
          if (model.ready && !(await model.ready(ask))) return refused('let go')
          await seam.hold(from.eye[0], from.eye[2])
          // In a lobby the model is asked once for a wish: whether it is asked again would turn on what the host's
          // world answers (where it stands, what falls), and a host never spends a visitor's model.
          r = await make({ ...how, picture: ask.picture, model: asking(model, each), ...(seam.lobby ? { tries: 1 } : {}) })
        }
        // If no open-sky spot took it (e.g. deliberate indoor/tunnel wish), fall back once without overhead rejection (never re-asking the model).
        if (r.state === 'held' && r.hold && !seam.lobby) {
          const hold = r.hold
          r = await withoutOverhead(() => putHeld({ hold, world, where: how.where, clear: false, by: seam.by(), journal, core: fresh, say: said(each) }))
        }
        const done = ended(r)
        if (done.state === 'held') asked.set(done, from)
        return done
      }, each)
    },
    put(held, how, each = () => {}) {
      const from = how.clear ? asked.get(held) ?? seam.eye() : seam.eye(), target = how.clear ? undefined : self.aim?.()
      return turn(async () => {
        const hold = held.held ? holds.get(held.held) : undefined
        if (!hold) return refused('that is not held any more: ask for it again')
        holds.delete(held.held!)
        const not = await seam.lobby?.may()
        if (not) return refused(not)
        await seam.hold(from.eye[0], from.eye[2])
        const done = ended(await putHeld({ hold, world, where: where(target, from), clear: how.clear, by: seam.by(), journal, core: fresh, say: said(each) }))
        if (done.state === 'held') asked.set(done, from)
        return done
      }, each)
    },
    // The last thing taken out in its turn, after whatever is being made: not while one is still settling.
    rule: async (_wish, how, each = () => {}) => { if (how?.undo) return turn(unmake, each); const done = refused('a rule is not written here'); each(done); return done },
    realm: async (_spec, each = () => {}) => { const done = refused('a realm is not made here'); each(done); return done },
    imagine: async () => null,
    drivable: async () => false,
    call: async () => null,
    unmake: () => turn(unmake, () => {}),
  }
  return self
}

/** The box of the world's cells that rows of cells `grain` to one of the world's lie in (the high corner not included). */
function boxOf(rows: Row[], grain: number): [number, number, number, number, number, number] {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
  for (const [x0, x1, y, z] of rows) {
    lo[0] = Math.min(lo[0], Math.floor(x0 / grain)); hi[0] = Math.max(hi[0], Math.floor((x1 - 1) / grain) + 1)
    lo[1] = Math.min(lo[1], Math.floor(y / grain)); hi[1] = Math.max(hi[1], Math.floor(y / grain) + 1)
    lo[2] = Math.min(lo[2], Math.floor(z / grain)); hi[2] = Math.max(hi[2], Math.floor(z / grain) + 1)
  }
  return [lo[0], lo[1], lo[2], hi[0], hi[1], hi[2]]
}

/** A living body's cells from the rows it would be laid as, from their low corner (as a world's process reads them: world.mjs `grid`). */
function grid(rows: Row[]): { cells: Int32Array; size: V3; low: V3 } | null {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
  for (const [x0, x1, y, z] of rows) { lo[0] = Math.min(lo[0], x0); hi[0] = Math.max(hi[0], x1); lo[1] = Math.min(lo[1], y); hi[1] = Math.max(hi[1], y + 1); lo[2] = Math.min(lo[2], z); hi[2] = Math.max(hi[2], z + 1) }
  const size = hi.map((h, a) => h - lo[a]) as V3
  // The core's own limit (bodies/living/mod.rs `spawn`): a bus is longer than 96 cells.
  if (!size.every((s) => s >= 1 && s <= 160) || size[0] * size[1] * size[2] > 96 ** 3) return null
  const cells = new Int32Array(size[0] * size[1] * size[2])
  for (const [x0, x1, y, z, k] of rows) for (let x = x0; x < x1; x++) cells[x - lo[0] + size[0] * (z - lo[2] + size[2] * (y - lo[1]))] = k
  return { cells, size, low: lo as V3 }
}

