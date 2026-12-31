// The city's AI billboards as a page feature (#2450): their pictures, the tally the player sees, the pins on the map
// and the golden RPG. Where they stand, what counts as down and how they are laid are ad-boards/hunt.ts and board.ts.
//
// A board is cells of the world, so every tool breaks it as it breaks a wall. Its ad is a picture that lies on the
// panel (screens.ts), on the side that faces the eye and only while the board is drawn as cells: past that the far model
// has the city, and the board is not there. The picture is masked by the tiles of the panel that stand, and a part that
// falls takes its part of the picture down with it (a `twin`).
//
// The pictures are the real ads' (#2475). They come with the site's private media (`media`: `ads.json` says which there
// are, `ads/<id>.webp` is one), and the sign worker reads each off the page's thread. An ad without one is set in type
// (ad-paint.ts), as every ad is in a build that has no private media.
//
// In a player's own city only, for now: in a shared one nobody has yet decided whose tally a board belongs to (#2447).
// What is earned here is kept with the player and works in every world (unlocks.ts).
import type { AdArt } from '../../../../../engine/page/ad-paint.ts'
import type { Edit } from '../../../../../engine/page/edits.ts'
import type { EngineFrame, Feature } from '../../../../../engine/page/feature-registry.ts'
import type { MapMarker } from '../../../../../engine/page/minimap.ts'
import { nearestColour } from '../../../../../engine/page/paint.ts'
import type { Piece } from '../../../../../engine/page/pieces.ts'
import type { Pass, Passes } from '../../../../../engine/page/plugins.ts'
import { screens, type Screen, type Screens, type Style } from '../../../../../engine/page/screens.ts'
import type { Born } from '../../../../../engine/page/told.ts'
import { unlock } from '../../../../../engine/page/unlocks.ts'
import { GOLDEN_RPG } from '../../../../../engine/page/weapon-roster.ts'
import { ADS } from '../ad-boards/ads.ts'
import { faceOut, mirrored, PANEL, TILES, type BoardRecord } from '../ad-boards/board.ts'
import { adHunt, type AdHunt, type Standing } from '../ad-boards/hunt.ts'
import { hangable } from '../ad-boards/pictures.ts'
import { PLACED } from '../ad-boards/placed.ts'
import { adTally, type AdTally } from '../ad-boards/records.ts'
import { vacantFor } from '../ad-boards/vacant.ts'

type V3 = [number, number, number]

export interface AdBoardsInit {
  device: GPUDevice
  format: GPUTextureFormat
  passes: Pick<Passes, 'add' | 'remove'>
  /** A phone holds smaller pictures. */
  small: boolean
  /** The folder of the site's private media, or null for a site without it. */
  media: string | null
  /** How far off the city is still cells (cells; 0: everywhere), and how big the cells drawn at a point are. */
  reach(): number
  cell(x: number, y: number, z: number): number
  day(): number
  dull(): number
  faced(): GPUTextureView | null
  /** Where a piece that is drawn as a slab of the world's own (`Piece.sbvDrawn`) is in this frame (cells), and how it is turned. */
  drawn(id: number): { pos: readonly number[]; rot: readonly number[] } | null
  lay(edit: Edit): number
  retained(seq: number): boolean
  kind(x: number, y: number, z: number): number
  done(): number
  editsSince(from: number): readonly { box: readonly number[] }[]
  strike(at: readonly [number, number, number], radius: number): void
  suspended(): boolean
  notice(text: string, ms: number): void
  told?(what: string, id: string): void
}

export interface AdBoardsFeature extends Feature<'ad-boards', AdBoardsInit> {
  /** The boards still to be taken down, once the first one is. */
  markers(): readonly MapMarker[]
  /** The pieces of the world on the move after a step of the physics, and those that broke off in it. */
  observePieces(born: readonly Born[], moving: ReadonlyMap<number, Piece>): void
  reset(): void
  rebindGpu(to: { device: GPUDevice; format: GPUTextureFormat }): void
  /** For the checks and the Studio: the tally, and each board near enough to be laid. */
  snapshot(): { down: number; total: number; laid: number; real: number; pictures: number; falling: number; boards: { id: string; ads: readonly [string, string | null]; mask: number; down: boolean; vacant: boolean; at: V3; showing: boolean }[] } | null
}

const M = 10
/** Seconds between looks at which pictures are wanted, and how many are begun in one: each is a paint and an upload. */
const TEND_EVERY = 0.08, BEGIN_MOST = 2
/** A picture's width in pixels, near and far, for a panel of 146 cells; it is the near one from when it shows this wide. */
const WIDE = { near: 1280, far: 320, phoneNear: 640, phoneFar: 256 }
/** Vinyl under its four lamps: how brightly it is lit by night, as a share of the day. */
const LAMPLIT = 0.62
/** The most parts of boards that carry their picture while they fall, and the fewest cells such a part has. */
const FALLING_MOST = 12, FALLING_LEAST = 160
/**
 * Seconds the board goes without the tiles a part took, while the page's world still has their cells: the physics tells
 * of the part at once, and the cells it took leave the world here up to half a second later when much breaks together.
 */
const TAKEN = 1.5
/** How long the list of real pictures is waited for (ms), with the boards bare. */
const LEARN_MOST = 8000
const PIN = '#8b5cf6', GLYPH = 'M2 4h20v11h-9v5h3v2H8v-2h3v-5H2z'

const BY_ID = new Map(ADS.map((a) => [a.id, a]))
/** What a side of a board shows: its ad, or a vacant notice. */
export function artOf(s: Pick<Standing, 'b' | 'vacant'>, side: 0 | 1): AdArt | null {
  const id = s.b.ads[side]
  return s.vacant ? vacantFor(s.b.id, side) : id ? BY_ID.get(id) ?? null : null
}
/** The real pictures there are: the ground colour of each, by ad. Null until the site has said which. */
let real: Readonly<Record<string, string>> | null = null
/** The real picture for a side of a board: where it is, and its ground. */
const photoOf = (s: Pick<Standing, 'b' | 'vacant'>, side: 0 | 1) => {
  const id = s.b.ads[side], ground = !s.vacant && id && real ? real[id] : undefined
  return ground && o?.media ? { src: new URL(`ads/${id}.webp`, o.media).href, ground } : null
}
const companyOf = (b: BoardRecord) => BY_ID.get(b.ads[0])?.co ?? 'AI'

/** Turns `v` by the quaternion `q` (x, y, z, w). */
export function turned(q: readonly number[], v: readonly number[]): V3 {
  const [x, y, z, w] = q, tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0])
  return [v[0] + w * tx + y * tz - z * ty, v[1] + w * ty + z * tx - x * tz, v[2] + w * tz + x * ty - y * tx]
}

/** A part of the world that broke off, as the physics tells of it: where its middle is, how it is turned, and its cells' box and faces about that (engine/core/src/support/mod.rs `faces_of`). */
export interface Part { id: number; pos: readonly number[]; rot: readonly number[]; low: readonly number[]; size: readonly number[]; faces: Uint32Array }
/** A picture as it lies: its middle, its halves across and up, and which of its tiles show (screens.ts). */
export interface Lying { at: readonly number[]; hu: readonly number[]; hv: readonly number[]; mask: number }
/** A place in the world, as the part has it. */
const inPart = (p: Part, at: readonly number[]) => turned([-p.rot[0], -p.rot[1], -p.rot[2], p.rot[3]], [at[0] - p.pos[0], at[1] - p.pos[1], at[2] - p.pos[2]])
/** How far off its picture a cell of the panel's face is, at most: that stands a cell and a bit off, and may have moved on since the last step. The panel's back is 7 off. */
const NEAR = 5
/** The tiles of a picture that a part took with it: more than half of the panel under each is on it. */
export function tilesOn(s: Lying, [cols, rows]: readonly [number, number], p: Part): number {
  const reach = Math.hypot(...s.hu) + Math.hypot(...s.hv) + Math.hypot(...p.size)
  if (!s.mask || Math.hypot(s.at[0] - p.pos[0], s.at[1] - p.pos[1], s.at[2] - p.pos[2]) > reach) return 0
  // The picture as the part has it: a cell's place on it is along both its halves, from -1 to 1, and it looks along `n`.
  const back = [-p.rot[0], -p.rot[1], -p.rot[2], p.rot[3]], at = inPart(p, s.at), hu = turned(back, s.hu), hv = turned(back, s.hv)
  const u2 = hu[0] ** 2 + hu[1] ** 2 + hu[2] ** 2, v2 = hv[0] ** 2 + hv[1] ** 2 + hv[2] ** 2, whole = Math.sqrt(u2 * v2)
  const n = [hu[1] * hv[2] - hu[2] * hv[1], hu[2] * hv[0] - hu[0] * hv[2], hu[0] * hv[1] - hu[1] * hv[0]].map((v) => v / whole)
  // How much panel there is under each tile: the faces of cells that look its reader's way, each as wide as it shows from there.
  const under = new Float32Array(cols * rows), { faces, low } = p, c = [0, 0, 0]
  for (let f = 0; f + 1 < faces.length; f += 2) {
    const a = faces[f], b = faces[f + 1], axis = (b >>> 8) & 3, shows = (b >>> 10) & 1 ? n[axis] : -n[axis], along = axis === 0 ? 2 : 0
    if (!(shows > 0)) continue
    for (let i = 0; i < 3; i++) c[i] = ((a >>> (10 * i)) & 1023) + 0.5 + low[i] - at[i]
    for (let k = (b & 255) || 1; k > 0; k--, c[along]++) {
      if (Math.abs(c[0] * n[0] + c[1] * n[1] + c[2] * n[2]) > NEAR) continue
      const u = (c[0] * hu[0] + c[1] * hu[1] + c[2] * hu[2]) / u2, v = (c[0] * hv[0] + c[1] * hv[1] + c[2] * hv[2]) / v2
      if (u > -1 && u < 1 && v > -1 && v < 1) under[Math.floor(((v + 1) / 2) * rows) * cols + Math.floor(((u + 1) / 2) * cols)] += shows
    }
  }
  let out = 0
  for (let i = 0; i < under.length; i++) if (under[i] > (2 * whole) / under.length) out |= 1 << i
  return (out & s.mask) >>> 0
}
/** A piece that broke off, as `tilesOn` takes it: where it lies at this moment. */
export const partOf = (b: Born, { pos, rot }: Pick<Piece, 'pos' | 'rot'>): Part => ({ id: b.id, pos: [...pos], rot: [...rot], low: b.com.map((v) => -v), size: b.size, faces: b.faces })

interface Face { screen: Screen; side: 0 | 1; near: boolean; /** The picture taking this one's place, until it has come. */ next: { screen: Screen; near: boolean } | null; /** Its tiles that fell with a part while the page's world still has their cells, and for how many seconds more they count as gone. */ off: number; offFor: number }
/** A picture on a part that fell: how it lies on it (`at`, `hu`, `hv`, as the part has them). */
interface Falling { piece: Piece; id: number; tiles: readonly [number, number]; screen: Screen; at: V3; hu: V3; hv: V3 }

let o: AdBoardsInit | null = null
let hunt: AdHunt | null = null
let tally: AdTally | null = null
let drawn: Screens | null = null
/** Which GPU `drawn` is of: a late one of a device that was lost is let go. */
let turn = 0
const faces = new Map<Standing, Face>()
let falling: Falling[] = []
/** The pins on the map, and the tally they were made at (another tab may count a board too). */
let pins: { down: number; list: readonly MapMarker[] } | null = null
let sinceTend = 0
/** Whether it was asked, on coming in, if the last board is down already: a city that lost some since owes it with no board left to shoot. */
let asked = false
/** The lens and the height of the last picture, for how big a board shows. */
let lens = { tanHalf: 0.7, tall: 1080 }

const dropFace = (s: Standing) => { const f = faces.get(s); f?.screen.destroy(); f?.next?.screen.destroy(); faces.delete(s) }
const dropPictures = () => {
  for (const s of [...faces.keys()]) dropFace(s)
  for (const f of falling) f.screen.destroy()
  falling = []
}
/** What of a board stands, as the reader of one of its sides has it. */
const seen = (s: Standing, side: 0 | 1) => (side ? mirrored(s.mask, s.b.kind) : s.mask)

const styleOf = (art: AdArt): Style => ({ ground: art.ground[0], ...(art.ground[1] ? { ground2: art.ground[1] } : {}), ink: art.ink, glows: !!art.led, least: LAMPLIT })
/** An ad set in type on a screen of lamps has one pixel for each; a real picture of one shows its lamps itself. */
const lamps = (s: Standing, side: 0 | 1, art: AdArt) => !!art.led && !photoOf(s, side)
function begin(s: Standing, side: 0 | 1, art: AdArt, near: boolean): Screen {
  const { wide, high } = s.shape, small = o!.small, photo = photoOf(s, side), leds = lamps(s, side, art)
  const px = (near ? (small ? WIDE.phoneNear : WIDE.near) : small ? WIDE.phoneFar : WIDE.far)
  // (A poster is a tenth as wide as a bulletin and seen from as much nearer: its height is given what a bulletin's width is, halved.)
  const pixels: [number, number] = leds ? [wide, high] : s.b.kind === 'kiosk' ? [Math.round((px / 2) * (wide / high)), px / 2] : [Math.round(px * (wide / PANEL.pole.wide)), Math.round(px * (high / PANEL.pole.wide))]
  const screen = drawn!.add({ pixels, tiles: [...TILES[s.b.kind]], leds, style: styleOf(art) })
  screen.hidden = true
  screen.mask = seen(s, side)
  screen.painted({ ad: art, ...(photo ? { photo: photo.src } : {}) })
  // (Turned about for its back: its right is the reader's there.)
  const sign = side ? -1 : 1, out = faceOut(s.b.kind) * sign, { mid, frame: { normal, right } } = s.shape
  screen.at = [mid[0] + normal[0] * out, mid[1], mid[2] + normal[1] * out]
  screen.hu = [(right[0] * wide * sign) / 2, 0, (right[1] * wide * sign) / 2]
  screen.hv = [0, high / 2, 0]
  return screen
}

/** Which boards show a picture, on which side, and how fine: the nearest are seen to first. */
function tend(eye: readonly number[]) {
  if (!o || !hunt || !drawn || !real) return
  const reach = o.reach() || Infinity, wanted: { s: Standing; side: 0 | 1; art: AdArt; near: boolean; d: number }[] = []
  for (const s of hunt.all) {
    const d = hunt.away(s, eye), { mid, wide, high, frame: { normal } } = s.shape
    const side = (eye[0] - mid[0]) * normal[0] + (eye[2] - mid[2]) * normal[1] >= 0 ? 0 : 1
    let f = faces.get(s)
    const art = s.seq && s.mask && d < reach - wide / 2 ? artOf(s, side) : null
    if (!art || (f && f.side !== side)) { dropFace(s); f = undefined }
    if (!art) continue
    // How wide it shows, straight on, in pixels; and a little less before it is let go of, so it does not go to and fro.
    const shows = ((s.b.kind === 'kiosk' ? high * 2 : PANEL.pole.wide) / Math.max(1, d)) * (lens.tall / (2 * lens.tanHalf))
    const near = !lamps(s, side, art) && shows > (o.small ? WIDE.phoneFar : WIDE.far) * (f?.near ? 0.8 : 1)
    if (!f || (f.near !== near && !f.next)) wanted.push({ s, side, art, near, d })
    if (!f) continue
    if (f.next?.screen.showing.ready) { f.next.screen.mask = f.screen.mask; f.screen.destroy(); f.screen = f.next.screen; f.near = f.next.near; f.next = null }
    f.screen.hidden = !f.screen.showing.ready
    const cell = o.cell(mid[0], mid[1], mid[2])
    f.screen.push = Number.isFinite(cell) ? cell * 1.8 : 0
  }
  wanted.sort((a, b) => a.d - b.d)
  for (const { s, side, art, near } of wanted.slice(0, BEGIN_MOST)) {
    const f = faces.get(s), screen = begin(s, side, art, near)
    if (f) f.next = { screen, near }
    else faces.set(s, { screen, side, near, next: null, off: 0, offFor: 0 })
  }
}

const lay = (f: Falling, pos: readonly number[], rot: readonly number[]) => {
  const at = turned(rot, f.at)
  f.screen.at = [pos[0] + at[0], pos[1] + at[1], pos[2] + at[2]]
  f.screen.hu = turned(rot, f.hu)
  f.screen.hv = turned(rot, f.hv)
}
/** Puts each falling picture on its part, as that is drawn now. */
function follow() {
  for (const f of falling) {
    const p = (f.piece.sbvDrawn && o!.drawn(f.id)) || f.piece
    lay(f, p.pos, p.rot)
  }
}
/** Gives a part the tiles of a picture that went with it, and says which. */
function take(from: Screen, tiles: readonly [number, number], p: Part, piece: Piece): number {
  const mask = tilesOn(from, tiles, p)
  if (!mask) return 0
  const screen = from.twin(), back = [-p.rot[0], -p.rot[1], -p.rot[2], p.rot[3]]
  screen.mask = mask
  screen.push = 1
  screen.hidden = false
  falling.push({ piece, id: p.id, tiles, screen, at: inPart(p, from.at), hu: turned(back, from.hu), hv: turned(back, from.hv) })
  from.mask = (from.mask & ~mask) >>> 0
  return mask
}
/** Has each picture show what stands of its board, without what fell off it. */
function follows(dt: number) {
  for (const [s, f] of faces) {
    const on = seen(s, f.side)
    // (Once its cells are seen to be gone, a tile that is there again is a part that came to rest where it was.)
    f.off = (f.offFor -= dt) > 0 ? (f.off & on) >>> 0 : 0
    f.screen.mask = (on & ~f.off) >>> 0
  }
}

function counted(s: Standing) {
  if (!o || !tally || !tally.add(s.b.id)) return
  const { down, total } = tally, what = `${companyOf(s.b)}'s billboard is down`
  o.told?.('down', s.b.id)
  if (down < total) {
    o.notice(down === 1 ? `${what}. 1 of ${total} AI billboards: the rest are on your map.` : `${what}. ${down} of ${total} AI billboards.`, down === 1 ? 7000 : 4000)
    return
  }
  o.notice(`${what}. That was the last of ${total} AI billboards.`, 9000)
  earn(s.b.id)
}
function earn(id: string) {
  if (!o || !tally || tally.down < tally.total || !unlock(GOLDEN_RPG)) return
  o.told?.('golden', id)
  o.notice('You earned the golden RPG. It is in the Rocket\'s place on the weapon wheel, in every world you join.', 12000)
}

async function openScreens() {
  if (!o) return
  const mine = ++turn, made = await screens(o.device, o.format)
  if (mine !== turn || !o) return
  drawn = made
  const drawScreens: Pass = (encoder, to, view, time) => {
    lens = { tanHalf: view.tanHalf, tall: to.size[1] }
    if (falling.length) follow()
    made.draw(encoder, to, view, time, o!.day(), o!.dull(), o!.faced())
  }
  o.passes.add('ad-boards', () => {}, { world: drawScreens })
}
/** Learns which real pictures the site has. Without them, or without an answer, the ads are set in type. */
async function learnReal(media: string | null) {
  if (!media) { real = {}; return }
  const mine = o
  try {
    const r = await fetch(new URL('ads.json', media), { signal: AbortSignal.timeout(LEARN_MOST) })
    if (!r.ok) throw new Error(`${r.status}`)
    const list = hangable(await r.json())
    if (o !== mine) return
    real = list.real
    if (list.refused.length) console.warn(`AI billboards set in type, for their pictures do not fit: ${list.refused.join('; ')}`)
  } catch (e) {
    if (o !== mine) return
    real = {}
    console.warn(`the AI billboards' real pictures did not come: ${e instanceof Error ? e.message : String(e)}`)
  }
}
const noPictures = (e: unknown) => console.warn(`the AI billboards have no pictures: ${e instanceof Error ? e.message : String(e)}`)

export const adBoardsFeature: AdBoardsFeature = {
  id: 'ad-boards',
  init(init) {
    o = init
    tally = adTally(PLACED.map((b) => b.id))
    const book = tally
    hunt = adHunt(PLACED, {
      lay: init.lay, retained: init.retained, kind: init.kind, done: init.done, editsSince: init.editsSince,
      counted: (id) => book.has(id), count: counted, strike: init.strike,
      colours: (s) => ([0, 1] as const).map((side) => { const art = artOf(s, side); return art?.led ? 13 : nearestColour(photoOf(s, side)?.ground ?? art?.ground[0] ?? '#8a8d92') }) as [number, number],
    }, (b) => TILES[b.kind])
    void learnReal(init.media)
    void openScreens().catch(noPictures)
  },
  onTick(dt: number, frame: EngineFrame) {
    if (!o || !hunt || o.suspended()) return
    if (!asked) { asked = true; earn('') }
    hunt.step(dt, frame.eye)
    follows(dt)
    if ((sinceTend += dt) < TEND_EVERY) return
    sinceTend = 0
    tend(frame.eye)
  },
  markers() {
    if (!tally || !hunt) return []
    // (The hunt is on from the first one: a player who has shot none has no pins of it.)
    const { down } = tally
    if (pins?.down !== down) pins = { down, list: down === 0 ? [] : hunt.all.filter((s) => !tally!.has(s.b.id))
      .map(({ b }) => ({ x: b.at[0] / M, z: b.at[1] / M, name: companyOf(b), colour: PIN, glyph: GLYPH, kind: 'board' })) }
    return pins.list
  },
  observePieces(born, moving) {
    if (!hunt || (!falling.length && !(born.length && faces.size))) return
    const gone = falling.filter((f) => moving.get(f.id) !== f.piece)
    if (born.length) for (const b of [...born].sort((a, c) => c.cells - a.cells)) {
      if (falling.length - gone.length >= FALLING_MOST || b.cells < FALLING_LEAST) break
      const piece = moving.get(b.id)
      if (piece?.born !== b) continue   // (It broke again within the one answer.)
      const p = partOf(b, piece)
      // One that broke in its fall is told by its own parts, each with its share of the picture.
      for (const f of gone) take(f.screen, f.tiles, p, piece)
      for (const [s, face] of faces) if (!face.screen.hidden) {
        const mask = take(face.screen, TILES[s.b.kind], p, piece)
        if (mask) { face.off = (face.off | mask) >>> 0; face.offFor = TAKEN }
      }
    }
    for (const f of gone) f.screen.destroy()
    if (gone.length) falling = falling.filter((f) => !gone.includes(f))
  },
  reset() {
    dropPictures()
    hunt?.reset()
  },
  rebindGpu(to) {
    if (!o) return
    faces.clear(); falling = []; drawn = null
    o.passes.remove('ad-boards')
    o = { ...o, ...to }
    void openScreens().catch(noPictures)
  },
  snapshot: () => (hunt && tally ? {
    down: tally.down, total: tally.total, laid: hunt.all.filter((s) => s.seq).length, real: Object.keys(real ?? {}).length, pictures: faces.size, falling: falling.length,
    boards: hunt.all.filter((s) => s.seq).map((s) => ({ id: s.b.id, ads: s.b.ads, mask: s.mask, down: s.down, vacant: s.vacant, at: [...s.shape.mid] as V3, showing: faces.get(s)?.screen.hidden === false })),
  } : null),
  destroy() {
    turn++
    dropPictures()
    o?.passes.remove('ad-boards')
    o = null; hunt = null; tally = null; drawn = null; pins = null; asked = false; real = null
  },
}
