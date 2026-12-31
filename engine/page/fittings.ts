// Architectural fittings near the eye (#2647): awnings, shop signs, fire escapes, railings and brackets, streamed from a
// maker in tiles. World units here and at the worker boundary are 10 cm cells. Nothing here runs per frame: the choice of
// what to draw is made on a 5 m grid, when a tile arrives and when something falls. fittings-view.ts draws the result.
import {
  FALLEN, FITTING_STRIDE, FITTING_TILE, fallenFittings, fittingText, LIT, SORT, tenantBoards, type FittingAnswer, type FittingAsk,
  type Tenant,
} from './fitting-wire.ts'
import { NOMINAL } from './fittings-mesh.ts'
import { materials } from './march/materials.ts'
import { palette } from './palette.ts'
import type { SignSpec } from './storefront-signs.ts'

export { fallenFittings, FITTING_STRIDE, FITTING_TILE, fittingWire, SORT, type FittingAnswer, type FittingAsk } from './fitting-wire.ts'

export const FITTING_BUDGETS = {
  desktop: { reach: 2000, fittings: 512, instances: 1024, triangles: 120_000, detail: 500, signs: 32, bytes: 1_000_000, draws: 12 },
  phone: { reach: 800, fittings: 128, instances: 192, triangles: 20_000, detail: 250, signs: 12, bytes: 350_000, draws: 8 },
} as const
export type FittingTier = keyof typeof FITTING_BUDGETS

/** Words a packed fitting takes, and so a drawn instance (fittings-view.ts, WGSL `FitIn`). */
export const INSTANCE_WORDS = 12
const SCALE = 32, GRID = 50
/** Lettering is readable to here (cells). A phone's is half. */
const SIGN_REACH = 900
/**
 * How soon a sort gives way, by its number. A bracket is a hand's width of trim: it is chosen as if it stood three
 * times as far off, so a cornice full of them never pushes the fire escape across the street out of the budget.
 */
const WEIGHT = [0, 1, 1, 1, 1, 2, 3, 0]
const DEEPEST = 3
/** Paint for a slot the record leaves empty: plaster under the cloth or board, steel for the ironwork. */
const PLASTER = 9, STEEL = 12

interface Loaded {
  words: Int32Array
  text: string[]
  /** The greatest WEIGHT kept, and whether the maker told of more than that. */
  depth: number
  more: boolean
}
interface Tile {
  x: number; z: number; key: string; distance: number; near: number; loaded?: Loaded; retryAt: number
  /** Records the tile takes at each depth, once a maker has told of them. */
  cost?: readonly number[]
}

/** Leaves out plants, what has fallen, and sorts too small to see from this far. */
function keep(words: Int32Array, text: readonly string[], depth: number, most: number): Loaded {
  const n = words.length / FITTING_STRIDE
  const kept: number[] = []
  let more = false
  // By weight, so that a tile richer than the whole budget loses its smallest trim first.
  for (let weight = 1; weight <= DEEPEST; weight++) for (let i = 0; i < n; i++) {
    const at = i * FITTING_STRIDE
    if (WEIGHT[words[at + 1] & 255] !== weight || (words[at + 1] >>> 24) & FALLEN) continue
    if (weight > depth) more = true
    else if (kept.length < most) kept.push(i)
  }
  const out = new Int32Array(kept.length * FITTING_STRIDE)
  kept.forEach((from, to) => out.set(words.subarray(from * FITTING_STRIDE, (from + 1) * FITTING_STRIDE), to * FITTING_STRIDE))
  return { words: out, text: kept.map(i => text[i]), depth, more }
}

let colours: { paint: Float32Array; stuff: Float32Array } | undefined
/** A kind's colour as the sign painter takes it. The tables are linear, the picture is not. */
function hex(kind: number): string {
  colours ??= { paint: palette(), stuff: materials() }
  const own = kind >>> 8
  const table = own ? colours.paint : colours.stuff, at = own ? own * 4 : (kind & 15) * 8
  return `#${[0, 1, 2].map(k => Math.round(255 * Math.min(1, table[at + k]) ** (1 / 2.2)).toString(16).padStart(2, '0')).join('')}`
}

export class Fittings {
  readonly tier: FittingTier
  readonly budget: typeof FITTING_BUDGETS[FittingTier]
  /**
   * The chosen fittings, nearest first, `INSTANCE_WORDS` each. Position from the anchor (3 floats), then
   * yaw16 | mirrored << 16 | form << 17 | sort << 20 | lit << 24, width, height, out and the distance it is gone at
   * (4 floats, cells), kinds[0] | kinds[1] << 16, kinds[2], seed, and a word the view fills.
   */
  readonly floats: Float32Array<ArrayBuffer>
  readonly uints: Uint32Array<ArrayBuffer>
  anchorX = 0
  anchorZ = 0
  count = 0
  /** Changes when `signs()` would answer differently. */
  signRevision = 0
  private tiles: Tile[] = []
  private limit = 0
  private pending?: { id: number; tile: Tile; depth: number }
  private serial = 0
  private unavailable = false
  private gridX = NaN
  private gridZ = NaN
  private dirty = true
  private revision = 0
  private fallsSeen = -1
  private tenantsSeen = -1
  private lettering: SignSpec[] = []
  private letteringKey = ''

  constructor(tier: FittingTier) {
    this.tier = tier
    this.budget = FITTING_BUDGETS[tier]
    this.floats = new Float32Array(this.budget.fittings * INSTANCE_WORDS)
    this.uints = new Uint32Array(this.floats.buffer)
  }

  /** Drops cached tiles and in-flight requests so the next frame re-lists fittings after a live rules reload. */
  reset(): void {
    this.tiles = []
    this.pending = undefined
    this.serial++
    this.gridX = NaN
    this.gridZ = NaN
    this.count = 0
    this.dirty = true
    this.revision++
    this.lettering = []
    this.letteringKey = ''
    this.signRevision++
  }

  private depthAt(near: number): number {
    return Math.max(1, Math.min(DEEPEST, Math.floor(this.budget.reach / Math.max(1, near))))
  }

  /** Call as the eye moves. Work happens only when it crosses the 5 m grid or something has fallen. */
  update(x: number, z: number): void {
    if (!(Math.abs(x) < 2 ** 26 && Math.abs(z) < 2 ** 26)) throw new RangeError('Fitting camera')
    if (this.fallsSeen !== fallenFittings.revision) {
      this.fallsSeen = fallenFittings.revision
      this.dirty = true
    }
    if (this.tenantsSeen !== tenantBoards.revision) {
      this.tenantsSeen = tenantBoards.revision
      this.dirty = true
    }
    const gx = Math.round(x / GRID) * GRID, gz = Math.round(z / GRID) * GRID
    if (gx === this.gridX && gz === this.gridZ) return
    this.gridX = gx
    this.gridZ = gz
    const old = new Map(this.tiles.map(t => [t.key, t])), tiles: Tile[] = []
    // The grid is up to 36 cells from the eye.
    const r = this.budget.reach + 36, side = FITTING_TILE
    for (let tz = Math.floor((gz - r) / side); tz * side <= gz + r; tz++) {
      for (let tx = Math.floor((gx - r) / side); tx * side <= gx + r; tx++) {
        const dx = (tx + 0.5) * side - gx, dz = (tz + 0.5) * side - gz
        const near = Math.hypot(Math.max(0, Math.abs(dx) - side / 2), Math.max(0, Math.abs(dz) - side / 2))
        if (near > r) continue
        const key = `${tx}_${tz}`
        const tile = old.get(key) ?? { x: tx * side, z: tz * side, key, distance: 0, near: 0, retryAt: 0 }
        tile.distance = dx * dx + dz * dz
        tile.near = near
        const depth = this.depthAt(near)
        if (tile.loaded && tile.loaded.depth > depth) {
          const { words, text, more } = tile.loaded
          tile.loaded = keep(words, text, depth, this.budget.fittings)
          tile.loaded.more ||= more
        }
        tiles.push(tile)
      }
    }
    this.tiles = tiles.sort((a, b) => a.distance - b.distance || a.z - b.z || a.x - b.x)
    this.trim()
    this.dirty = true
  }

  // Hold at most twice what can be drawn, as an unbroken run of the nearest tiles. A dropped tile keeps its cost,
  // so the same overflow is not fetched and dropped again.
  private trim(): void {
    let records = 0
    this.limit = this.tiles.length
    this.tiles.forEach((tile, i) => {
      records += tile.cost?.[this.depthAt(tile.near)] ?? 0
      if (records <= 2 * this.budget.fittings) return
      this.limit = Math.min(this.limit, i)
      tile.loaded = undefined
    })
  }

  nextRequest(now = performance.now()): FittingAsk | undefined {
    if (this.pending || this.unavailable) return
    for (let i = 0; i < this.limit; i++) {
      const tile = this.tiles[i], { loaded } = tile, depth = this.depthAt(tile.near)
      if (tile.retryAt > now || (loaded && !(loaded.more && loaded.depth < depth))) continue
      this.pending = { id: ++this.serial, tile, depth }
      return { kind: 'fittings', id: this.serial, x: tile.x, z: tile.z, size: FITTING_TILE }
    }
  }

  /** Asks for the nearest missing tile over a port of its own, so no reply reaches the maker's column handler.
   * A maker that was let go cannot answer, so the port has a time limit. Returns whether it asked. */
  request(worker: Pick<Worker, 'postMessage'>, receive?: (answer: FittingAnswer, accepted: boolean) => void): boolean {
    const ask = this.nextRequest()
    if (!ask) return false
    const { port1, port2 } = new MessageChannel()
    let done = false
    const finish = (answer: FittingAnswer) => {
      if (done) return
      done = true
      clearTimeout(timeout)
      port1.onmessage = null
      port1.close()
      const accepted = this.hear(answer)
      receive?.(answer, accepted)
    }
    const timeout = setTimeout(() => finish({ kind: 'fittings', id: ask.id, failed: 'Fitting tile timed out' }), 10_000)
    port1.onmessage = (event: MessageEvent<FittingAnswer>) => finish(event.data)
    try {
      worker.postMessage({ ...ask, reply: port2 }, [port2])
    } catch (error) {
      port2.close()
      finish({ kind: 'fittings', id: ask.id, failed: String(error) })
    }
    return true
  }

  hear(answer: FittingAnswer, now = performance.now()): boolean {
    if (answer.id !== this.pending?.id) return false
    const { tile, depth } = this.pending
    this.pending = undefined
    if (!this.tiles.includes(tile)) return false
    if ('unavailable' in answer) this.unavailable = true
    if (!('words' in answer)) {
      tile.retryAt = now + 1000
      return false
    }
    const { words, text } = answer, cost = [0, 0, 0, 0]
    if (words.length % FITTING_STRIDE) throw new RangeError('Truncated FittingWire')
    const letters: string[] = []
    for (let i = 0; i * FITTING_STRIDE < words.length; i++) {
      const sort = words[i * FITTING_STRIDE + 1] & 255
      if (!words[i * FITTING_STRIDE] || sort < 1 || sort > SORT.Plant) throw new RangeError('Invalid FittingWire')
      letters.push(fittingText(words, text, i))
      if ((words[i * FITTING_STRIDE + 1] >>> 24) & FALLEN || !WEIGHT[sort]) continue
      for (let d = WEIGHT[sort]; d <= DEEPEST; d++) cost[d] = Math.min(this.budget.fittings, cost[d] + 1)
    }
    tile.loaded = keep(words, letters, depth, this.budget.fittings)
    tile.cost = cost
    this.trim()
    this.dirty = true
    return !!tile.loaded
  }

  /** Chooses and packs if anything has changed. The number returned stays the same until the packed words differ. */
  pack(): number {
    if (!this.dirty) return this.revision
    this.dirty = false
    const { reach, fittings } = this.budget
    const near: { words: Int32Array; at: number; text: string; far: number }[] = []
    for (const { loaded } of this.tiles) {
      if (!loaded) continue
      const { words, text } = loaded
      for (let i = 0; i < text.length; i++) {
        const at = i * FITTING_STRIDE
        if (fallenFittings.ids.has(words[at] >>> 0)) continue
        const far = WEIGHT[words[at + 1] & 255] * Math.hypot(words[at + 2] / SCALE - this.gridX, words[at + 4] / SCALE - this.gridZ)
        if (far <= reach) near.push({ words, at, text: text[i], far })
      }
    }
    near.sort((a, b) => a.far - b.far || (a.words[a.at] >>> 0) - (b.words[b.at] >>> 0))
    // Where the budget runs out, the last ones dissolve there and not at the full reach.
    const edge = near.length > fittings ? near[fittings].far : reach
    near.length = Math.min(near.length, fittings)
    this.anchorX = this.gridX
    this.anchorZ = this.gridZ
    this.count = near.length
    const f = this.floats, u = this.uints
    near.forEach(({ words: w, at }, slot) => {
      const o = slot * INSTANCE_WORDS, meta = w[at + 1], sort = meta & 255, form = (meta >>> 8) & 255
      // Whole 1/32 cells from the anchor are exact in f32. City coordinates are not.
      f[o] = (w[at + 2] - this.anchorX * SCALE) / SCALE
      f[o + 1] = w[at + 3] / SCALE
      f[o + 2] = (w[at + 4] - this.anchorZ * SCALE) / SCALE
      u[o + 3] = (w[at + 5] & 0x1ffff) | Math.min(form, 3) << 17 | sort << 20 | ((meta >>> 24) & LIT) << 24
      const [width, height, out] = sort === SORT.Awning ? [6, 3, 4] : [0.25, 0.25, 0.25] // awningMesh's least size
      f[o + 4] = Math.max(width, ((w[at + 6] << 16) >> 16) / 4)
      f[o + 5] = Math.max(height, (w[at + 6] >> 16) / 4)
      f[o + 6] = Math.max(out, ((w[at + 7] << 16) >> 16) / 4)
      f[o + 7] = edge / WEIGHT[sort]
      const body = w[at + 8] & 65535 || PLASTER
      u[o + 8] = body | (w[at + 8] >>> 16 || body) << 16
      u[o + 9] = w[at + 9] & 65535 || STEEL
      u[o + 10] = w[at + 14]
      u[o + 11] = 0
    })
    this.letter(near)
    return ++this.revision
  }

  private letter(near: readonly { words: Int32Array; at: number; text: string; far: number }[]): void {
    const signs = near.filter(({ text, far, words, at }) =>
      text.trim() && far <= (this.tier === 'phone' ? SIGN_REACH / 2 : SIGN_REACH) && [SORT.Fascia, SORT.Blade].includes((words[at + 1] & 255) as 2 | 3))
    signs.length = Math.min(signs.length, this.budget.signs)
    const lets = signs.map(({ words, at }) => tenantBoards.of(words[at + 2] / SCALE, words[at + 3] / SCALE, words[at + 4] / SCALE))
    const key = signs.map(({ words, at }, i) => `${words.subarray(at, at + FITTING_STRIDE)} ${lets[i]?.name ?? ''}`).sort().join('|')
    if (key === this.letteringKey) return
    this.letteringKey = key
    this.lettering = signs.map(({ words, at, text }, i) => signSpec(words, at, text, this.tier === 'phone' ? SIGN_REACH / 2 : SIGN_REACH, lets[i]))
    this.signRevision++
  }

  /** The lettered faces near enough to read, for the street's own sign pass (`StorefrontSigns.lend`). It paints them in
   * its atlas and gives the lit ones their light, so a fitting needs neither an atlas nor lamps of its own. */
  signs(): readonly SignSpec[] { return this.lettering }

  /** Diagnostic snapshot of nearby packed fittings sorted by distance (cells), for look & budget gates (#2647). */
  nearFittings(x: number, z: number, maxDistCells = 800): Array<{
    readonly seed: number
    readonly sort: number
    readonly sortName: string
    readonly form: number
    readonly lit: boolean
    readonly x: number
    readonly y: number
    readonly z: number
    readonly width: number
    readonly height: number
    readonly out: number
    readonly yaw: number
    readonly dist: number
  }> {
    const names = ['', 'Awning', 'Fascia', 'Blade', 'FireEscape', 'Railing', 'Bracket', 'Plant']
    const out: Array<{
      seed: number; sort: number; sortName: string; form: number; lit: boolean
      x: number; y: number; z: number; width: number; height: number; out: number; yaw: number; dist: number
    }> = []
    for (let i = 0; i < this.count; i++) {
      const o = i * INSTANCE_WORDS, meta = this.uints[o + 3]
      const fx = this.anchorX + this.floats[o], fy = this.floats[o + 1], fz = this.anchorZ + this.floats[o + 2]
      const dist = Math.hypot(fx - x, fz - z)
      if (dist > maxDistCells) continue
      const sort = (meta >>> 20) & 15
      out.push({
        seed: this.uints[o + 10],
        sort,
        sortName: names[sort] ?? 'Unknown',
        form: (meta >>> 17) & 3,
        lit: ((meta >>> 24) & 1) !== 0,
        x: fx, y: fy, z: fz,
        width: this.floats[o + 4], height: this.floats[o + 5], out: this.floats[o + 6],
        yaw: (meta & 65535) * (Math.PI / 32768),
        dist,
      })
    }
    out.sort((a, b) => a.dist - b.dist || a.seed - b.seed)
    return out
  }

  stats() {
    let records = 0, bytes = this.floats.byteLength
    for (const { loaded } of this.tiles) {
      if (!loaded) continue
      records += loaded.text.length
      bytes += loaded.words.byteLength
      for (const text of loaded.text) bytes += 2 * text.length
    }
    return { tiles: this.tiles.length, records, fittings: this.count, signs: this.lettering.length, bytes }
  }
}

/** The printed face of a fascia or blade, just clear of its bevel (fittings-mesh.ts signMesh). */
function signSpec(w: Int32Array, at: number, trade: string, reach: number, tenant?: Tenant): SignSpec {
  const blade = (w[at + 1] & 255) === SORT.Blade, yaw = (w[at + 5] & 65535) * (Math.PI / 32768)
  const wide = ((w[at + 6] << 16) >> 16) / 4, high = (w[at + 6] >> 16) / 4, out = ((w[at + 7] << 16) >> 16) / 4
  const away = [Math.sin(yaw), Math.cos(yaw)], along = [away[1], -away[0]]
  // The board of a blade starts two of its nine cells out from the wall and reads both ways along it.
  const from = blade ? 2 * out / NOMINAL.Blade[2] : 0
  const half = blade ? (out - from) / 2 * (1 - 0.64 / 7) : wide / 2 * (1 - 0.64 / NOMINAL.Fascia[0])
  const tall = high / 2 * (1 - 0.64 / NOMINAL[blade ? 'Blade' : 'Fascia'][1])
  const reads = blade ? away : along, faces = blade ? [-away[1], away[0]] : away
  const board = tenant?.bg ?? hex(w[at + 8] & 65535 || PLASTER), ink = tenant?.ink ?? hex(w[at + 8] >>> 16 || STEEL)
  const middle = blade ? (from + out) / 2 : out
  return {
    // (A slot of the sign pass is painted once for an id.)
    id: `fitting-${w[at] >>> 0}${tenant ? ` ${tenant.name}` : ''}`, title: tenant?.name ?? trade, category: 'fitting', kind: blade ? 'blade' : 'fascia',
    at: [w[at + 2] / SCALE + away[0] * middle, w[at + 3] / SCALE - high / 2, w[at + 4] / SCALE + away[1] * middle],
    hu: [reads[0] * half, 0, reads[1] * half], hv: [0, tall, 0], normal: [faces[0], 0, faces[1]],
    both: blade, plain: { aspect: half / tall, thick: blade ? wide / 2 : 0 }, maxDistCells: reach,
    style: { bg: board, ink, accent: ink, trim: hex(w[at + 9] & 65535 || STEEL), font: 'bold', glow: ((w[at + 1] >>> 24) & LIT) !== 0 },
  }
}
