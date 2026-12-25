// Surveyed trees, hedges, shrubs and planter plants (#2647). World units here and at the worker boundary are
// 10 cm cells. A hedge lobe is a lobe of the `shrub` form with its own reach and cap.
import type { DynamicShadows } from './dynamic-shadows.ts'
import { type DownTree, FallenTrees, MAX_DOWN } from './fallen-trees.ts'
import { lobeMesh, palmMesh, VERTEX_WORDS, type LobeForm, type PalmForm } from './street-tree-mesh.ts'

export const TREE_STRIDE = 12 // bay/trees.rs TreeWire
export const INSTANCE_WORDS = 12
export const TREE_TILE = 500
// `lobes` caps tree instances and `hedges` hedge instances. `instances` is their sum: what a view's buffer holds.
export const TREE_BUDGETS = {
  desktop: { reach: 2600, trees: 1280, lobes: 8192, hedgeReach: 800, hedges: 4096, instances: 12288 },
  phone: { reach: 1200, trees: 320, lobes: 1536, hedgeReach: 400, hedges: 512, instances: 2048 },
} as const
/** The last cells of a tier's reach, over which a tree dissolves. Its leaf cells are still drawn under it there. */
export const TREE_FADE = 220
/** Trunks and palm stems cast from here as boxes in the moving shadows' map (dynamic-shadows.ts), as far as that map
 * reaches: the makers leave their cells out of the picture, and the sun's own map with them. */
export const TRUNK_SHADOWS = { reach: 1100, desktop: 128, phone: 0 } as const
/** Floats of one box: middle xyz, half extents xyz, then its turn as a quaternion xyzw. */
export const TRUNK_BOX_FLOATS = 10
/** Set in the flags of an instance that lies: its place is counted from its body's middle, in the body's own axes, and
 * its ID word is the row of `writePoses` that says where the body is. */
export const POSED = 1 << 27
/** Floats of one such row: the body's place from the eye and its turn, now and in the frame before, each as four. */
export const POSE_FLOATS = 16
/** The slot of a record whose tree is down. Nothing draws it there, and its leaves have left the world: until they are out
 * of the picture too they stay veiled (street-tree-view.ts). */
export const DOWN_SLOT = -2
/** How thin a stem is at its tip, as a share of its foot (`stemMesh`). */
const STEM_TIP = { palm: 0.84, other: 0.55 } as const
export type TreeAsk = { kind: 'trees'; id: number; x: number; z: number; size: number }
export type TreeAnswer = { kind: 'trees'; id: number } & (
  | { words: Int32Array<ArrayBuffer> } | { unavailable: true } | { lacking: true } | { failed: string }
)

const forms = ['broadleaf', 'plane', 'ficus', 'gum', 'cypress', 'fan', 'feather', 'shrub'] as const
const parts = ['stem', 'lobe', 'palm'] as const
const SCALE = 32, TURN = 65536, INTACT = 0xffffffff
const SHRUB = 7 // forms.indexOf('shrub')
const isHedge = (meta: number) => ((meta >>> 8) & 255) === SHRUB
/** A hedge lobe swells past its leaves to hold their corners (`HEDGE_SWELL` in bay/trees.rs), so its clumps
 * sample this far in, where the cells a car tears are. */
const HEDGE_TEAR = 0.7
const HEDGE_BIN = 16 // cells a side of the squares that find hedge lobes under an edited cell
const BINS = 64 // nearest-first steps of hedge reach, by equal area
const families = ['broadleaf', 'plane', 'ficus', 'gum', 'cypress', 'fan', 'feather', 'stem', 'palmStem'] as const
type Crown = LobeForm | PalmForm
function family(meta: number): number {
  const form = (meta >>> 8) & 255
  if ((meta & 255) === 1) return form === 5 || form === 6 ? 8 : 7
  return form === SHRUB ? 0 : form // shrubs share the broadleaf template
}

/** Inspect a record by index. The stream keeps the original integers until packing. */
export function treeWire(words: Int32Array, index = 0) {
  const i = index * TREE_STRIDE, meta = words[i + 1]
  if (!Number.isInteger(index) || i < 0 || i + TREE_STRIDE > words.length) throw new RangeError('TreeWire index')
  return {
    treeId: words[i] >>> 0, part: parts[(meta & 255) - 1], form: forms[(meta >>> 8) & 255],
    partIndex: (meta >>> 16) & 255, flags: meta >>> 24,
    x: words[i + 2] / SCALE, y: words[i + 3] / SCALE, z: words[i + 4] / SCALE,
    rx: words[i + 5] / SCALE, ry: words[i + 6] / SCALE, rz: words[i + 7] / SCALE,
    yawTurns: (words[i + 8] & 65535) / TURN, seed: words[i + 9] >>> 0,
    leafKind: words[i + 10] & 65535, barkKind: words[i + 10] >>> 16,
    foot: (words[i + 11] << 16) >> 16, top: words[i + 11] >> 16,
  }
}

// Use the actual L0 triangle labels, including the staggered lobe rings and
// palm whorls. Lower LODs retain a subset of these same bits.
const centres = new Map<Crown, Float64Array>()
function clumpCentres(form: Crown): Float64Array {
  const cached = centres.get(form)
  if (cached) return cached
  const mesh = form === 'fan' || form === 'feather' ? palmMesh(form, 0) : lobeMesh(form, 0)
  const xyz = new Float64Array(96), counts = new Uint16Array(32)
  for (let i = 0; i < mesh.length; i += VERTEX_WORDS) {
    const c = mesh[i + 7]
    counts[c]++
    for (let k = 0; k < 3; k++) xyz[c * 3 + k] += mesh[i + k]
  }
  for (let i = 0; i < 96; i++) xyz[i] /= counts[Math.floor(i / 3)]
  centres.set(form, xyz)
  return xyz
}

type Tear = { samples: Uint8Array; mask: number }
type Tree = {
  id: number; start: number; end: number; hidden: boolean; selected: boolean; hedge: boolean
  /** Whether it has come down (fallen-trees.ts), and how many cells of its stem are drawn standing all the same. */
  down: boolean; stub: number
}
/** A tree that lies: its records and clump masks as they were when it fell, whatever becomes of its tile. */
type Lying = {
  tree: DownTree; words: Int32Array; masks: Uint32Array; selected: boolean
  /** Where its body was drawn last: place and turn. */
  was: Float64Array; drawn: boolean
}
/** Only slots >= 0 are uploaded. A5 can read the original veil bounds with treeWire(words, i). */
export type ReadyTreeTile = { x: number; z: number; words: Int32Array; slots: Int32Array }
type Loaded = ReadyTreeTile & {
  trees: Tree[]
  /** Words of the tree records. Hedge records follow, unless they were dropped for distance. */
  treeWords: number
  hedged: boolean
  /** Hedge record offsets by the squares their lobes reach over. */
  bins: Map<number, number[]>
  tears: Map<number, Tear>
  minX: number; minZ: number; maxX: number; maxZ: number
}
type Tile = {
  x: number; z: number; key: string; distance: number
  // Counts of the last reply, kept when its records are dropped: tree records, trees and hedge lobes.
  records: number; roots: number; hedges: number
  /** Squared cells from the grid point to the nearest of the tile, and whether its hedges are worth holding. */
  near: number; wantsHedges: boolean
  loaded?: Loaded; retryAt: number
}

// Each clump samples the cell at its centre and its six face neighbours.
// Seven membership bits are sufficient even for repeated erases, overlapping
// edits and undo. No edit log or growing set of world coordinates.
function editCrown(tile: Loaded, i: number, x: number, y: number, z: number, erase: boolean): boolean {
  const w = tile.words
  let tear = tile.tears.get(i)
  if (!erase && !tear) return false
  const dx = x - w[i + 2] / SCALE, dy = y - w[i + 3] / SCALE, dz = z - w[i + 4] / SCALE
  const rx = w[i + 5] / SCALE, ry = w[i + 6] / SCALE, rz = w[i + 7] / SCALE
  const r = Math.max(rx, rz)
  if (Math.abs(dx) > r + 2 || Math.abs(dy) > ry + 2 || Math.abs(dz) > r + 2) return false
  const form = forms[(w[i + 1] >>> 8) & 255]
  const xyz = clumpCentres(form === 'shrub' ? 'broadleaf' : form)
  const pull = form === 'shrub' ? HEDGE_TEAR : 1
  const angle = (w[i + 8] & 65535) * (2 * Math.PI / TURN), cos = Math.cos(angle), sin = Math.sin(angle)
  const before = tear?.mask ?? INTACT
  for (let c = 0; c < 32; c++) {
    const u = pull * rx * xyz[3 * c], v = pull * rz * xyz[3 * c + 2]
    const a = Math.floor(u * cos - v * sin - dx)
    const b = Math.floor(pull * ry * xyz[3 * c + 1] - dy)
    const d = Math.floor(u * sin + v * cos - dz)
    if (Math.abs(a) + Math.abs(b) + Math.abs(d) > 1) continue
    const bit = 1 << (3 + a + 2 * b + 3 * d)
    if (!tear) {
      tear = { samples: new Uint8Array(32), mask: INTACT }
      tile.tears.set(i, tear)
    }
    const old = tear.samples[c], next = erase ? old | bit : old & ~bit
    if (old === next) continue
    tear.samples[c] = next
    let hits = 0
    for (let m = next; m; m &= m - 1) hits++
    tear.mask = (hits >= 4 ? tear.mask & ~(1 << c) : tear.mask | (1 << c)) >>> 0
  }
  if (!tear) return false
  if (!erase && !tear.samples.some(Boolean)) tile.tears.delete(i)
  return before !== tear.mask
}

const binKey = (x: number, z: number) => (x & 0xffff) | (z & 0xffff) << 16

// Tree records first, whatever order the reply has, so hedges can be dropped and fetched again while the tree
// records, their tears and their hides stay where they are.
function treesFirst(words: Int32Array): { words: Int32Array; treeWords: number } {
  let treeWords = 0, ordered = true
  for (let i = 0; i < words.length; i += TREE_STRIDE) {
    if (isHedge(words[i + 1])) continue
    ordered &&= i === treeWords
    treeWords += TREE_STRIDE
  }
  if (ordered) return { words, treeWords }
  const out = new Int32Array(words.length)
  let tree = 0, hedge = treeWords
  for (let i = 0; i < words.length; i += TREE_STRIDE) {
    const record = words.subarray(i, i + TREE_STRIDE)
    if (isHedge(words[i + 1])) {
      out.set(record, hedge)
      hedge += TREE_STRIDE
    } else {
      out.set(record, tree)
      tree += TREE_STRIDE
    }
  }
  return { words: out, treeWords }
}

function load(tile: Tile, reply: Int32Array): Loaded {
  if (reply.length % TREE_STRIDE) throw new RangeError('Truncated TreeWire')
  const { words, treeWords } = treesFirst(reply)
  const trees: Tree[] = [], bins = new Map<number, number[]>()
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity, roots = 0
  for (let i = 0; i < words.length; i += TREE_STRIDE) {
    const id = words[i] >>> 0, meta = words[i + 1], hedge = i >= treeWords
    if (!id || !parts[(meta & 255) - 1] || !forms[(meta >>> 8) & 255]) throw new RangeError('Invalid TreeWire')
    // Bound actual lobes (including overhangs) once, to skip distant tiles
    // when a blast or edit replay delivers many individual leaf cells.
    if ((meta & 255) !== 1) {
      const x = words[i + 2] / SCALE, z = words[i + 4] / SCALE
      const r = Math.max(words[i + 5], words[i + 7]) / SCALE + 2
      minX = Math.min(minX, x - r)
      minZ = Math.min(minZ, z - r)
      maxX = Math.max(maxX, x + r)
      maxZ = Math.max(maxZ, z + r)
      if (hedge) {
        for (let bz = Math.floor((z - r) / HEDGE_BIN); bz * HEDGE_BIN <= z + r; bz++) {
          for (let bx = Math.floor((x - r) / HEDGE_BIN); bx * HEDGE_BIN <= x + r; bx++) {
            const key = binKey(bx, bz), bin = bins.get(key)
            if (bin) bin.push(i)
            else bins.set(key, [i])
          }
        }
      }
    }
    const last = trees.at(-1)
    if (last?.id === id && last.hedge === hedge) last.end += TREE_STRIDE
    else {
      trees.push({ id, start: i, end: i + TREE_STRIDE, hidden: false, selected: false, hedge, down: false, stub: 0 })
      if (!hedge) roots++
    }
  }
  tile.records = treeWords / TREE_STRIDE
  tile.roots = roots
  tile.hedges = (words.length - treeWords) / TREE_STRIDE
  return {
    x: tile.x, z: tile.z, words, trees, treeWords, hedged: true, bins, minX, minZ, maxX, maxZ,
    slots: new Int32Array(words.length / TREE_STRIDE), tears: new Map(),
  }
}

/** A tile fetched again for its hedges keeps what was done to its trees. */
function carry(from: Loaded, to: Loaded) {
  const hidden = new Set(from.trees.filter(t => t.hidden).map(t => t.id))
  for (const tree of to.trees) tree.hidden = hidden.has(tree.id)
  for (const [i, tear] of from.tears) {
    if (i < to.treeWords && to.words[i] === from.words[i] && to.words[i + 1] === from.words[i + 1]) to.tears.set(i, tear)
  }
}

function dropHedges(tile: Loaded) {
  tile.words = tile.words.slice(0, tile.treeWords)
  tile.slots = new Int32Array(tile.treeWords / TREE_STRIDE)
  tile.trees = tile.trees.filter(t => !t.hedge)
  tile.bins = new Map()
  for (const i of tile.tears.keys()) if (i >= tile.treeWords) tile.tears.delete(i)
  tile.hedged = false
}

/** Pull one tile at a time on an idle maker. Deliver its reply to hear(), then
 * replay persistent world edits for that tile before pack(). All local state
 * (including hides and damage) belongs to the tile and dies on eviction. A held
 * tile whose hedges were dropped for distance is heard again when the camera
 * returns: its tree damage and hides stay, and the replay tears its hedges.
 * A tree that has come down is left out where it stood and drawn on its body (`fallen`), in the same instances. */
export class StreetTrees {
  readonly budget: typeof TREE_BUDGETS[keyof typeof TREE_BUDGETS]
  readonly floats: Float32Array<ArrayBuffer>
  readonly uints: Uint32Array<ArrayBuffer>
  readonly groups = families.map(family => ({ family, first: 0, count: 0 }))
  readonly readyTiles = new Map<string, ReadyTreeTile>()
  private tiles: Tile[] = []
  private pending?: { id: number; tile: Tile }
  private serial = 0
  private unavailable = false
  private gridX = NaN
  private gridZ = NaN
  private eyeX = NaN
  private eyeZ = NaN
  private dirty = true
  private revision = 0
  private limit = 0
  private readonly bins = new Uint32Array(BINS)
  private readonly trunkShadows: number
  private readonly trunkFar: Float64Array
  private readonly trunkBoxes: Float32Array
  private readonly fallen: FallenTrees
  private readonly lying = new Map<number, Lying>()
  /** Those of them that are packed, by their rows in `writePoses`. */
  private readonly posed: Lying[] = []
  anchorX = 0
  anchorZ = 0
  count = 0

  constructor(tier: keyof typeof TREE_BUDGETS, fallen = new FallenTrees()) {
    this.budget = TREE_BUDGETS[tier]
    this.fallen = fallen
    fallen.heard = () => this.hearFallen()
    this.trunkShadows = TRUNK_SHADOWS[tier]
    this.trunkFar = new Float64Array(this.trunkShadows)
    this.trunkBoxes = new Float32Array(this.trunkShadows * TRUNK_BOX_FLOATS)
    this.floats = new Float32Array(this.budget.instances * INSTANCE_WORDS)
    this.uints = new Uint32Array(this.floats.buffer)
  }

  private invalidate() {
    if (this.dirty) return
    this.dirty = true
    this.readyTiles.clear()
  }

  // Replan once per 5 m. Pad the query circle by half the grid diagonal,
  // then test actual tree origins against the exact camera reach in select().
  update(x: number, z: number) {
    if (Math.abs(x) > 2 ** 31 || Math.abs(z) > 2 ** 31 || !Number.isFinite(x + z)) throw new RangeError('Tree camera')
    if (x === this.eyeX && z === this.eyeZ) return
    this.eyeX = x
    this.eyeZ = z
    const gx = Math.round(x / 50) * 50, gz = Math.round(z / 50) * 50
    if (gx !== this.gridX || gz !== this.gridZ) {
      this.gridX = gx
      this.gridZ = gz
      const old = new Map(this.tiles.map(t => [t.key, t]))
      const tiles: Tile[] = [], r = this.budget.reach + 36, side = TREE_TILE
      for (let tz = Math.floor((gz - r) / side); tz * side <= gz + r; tz++) {
        for (let tx = Math.floor((gx - r) / side); tx * side <= gx + r; tx++) {
          const dx = (tx + 0.5) * side - gx, dz = (tz + 0.5) * side - gz
          if (Math.max(0, Math.abs(dx) - side / 2) ** 2 + Math.max(0, Math.abs(dz) - side / 2) ** 2 > r * r) continue
          const key = `${tx}_${tz}`
          const tile = old.get(key) ?? {
            x: tx * side, z: tz * side, key, records: 0, roots: 0, hedges: 0,
            distance: 0, near: 0, wantsHedges: false, retryAt: 0,
          }
          tile.distance = dx * dx + dz * dz
          tile.near = Math.max(0, Math.abs(dx) - side / 2) ** 2 + Math.max(0, Math.abs(dz) - side / 2) ** 2
          tiles.push(tile)
        }
      }
      this.tiles = tiles.sort((a, b) => a.distance - b.distance || a.z - b.z || a.x - b.x)
      this.trim()
      this.invalidate()
    }
    this.select()
  }

  // Allow one extra draw budget for tiles crossing the reach boundary. Keep
  // only the nearest prefix, remembering the cost of its first rejected tile
  // so the same overflow cannot cause an endless fetch/evict loop.
  // Hedges reach much less far: tiles inside their reach hold them, nearest
  // first, until two draw budgets are held. The tile that crosses that line
  // keeps all of its own, so the camera's tile is never without them.
  private trim() {
    let roots = 0, records = 0, hedges = 0
    const hedgeReach = (this.budget.hedgeReach + 36) ** 2
    this.limit = this.tiles.length
    for (let i = 0; i < this.tiles.length; i++) {
      const tile = this.tiles[i]
      roots += tile.roots
      records += tile.records
      tile.wantsHedges = tile.near <= hedgeReach && hedges < 2 * this.budget.hedges
      if (tile.wantsHedges) hedges += tile.hedges
      if (roots > 2 * this.budget.trees || records > 2 * this.budget.lobes) {
        this.limit = Math.min(this.limit, i)
        tile.loaded = undefined
      } else if (!tile.wantsHedges && tile.loaded && tile.loaded.words.length > tile.loaded.treeWords) {
        this.invalidate()
        dropHedges(tile.loaded)
      }
    }
  }

  nextRequest(now = performance.now()): TreeAsk | undefined {
    if (this.pending || this.unavailable) return
    for (let i = 0; i < this.limit; i++) {
      const tile = this.tiles[i]
      // A loaded tile is asked again only for hedges it dropped and the camera has come back to.
      if (tile.loaded && (tile.loaded.hedged || !tile.wantsHedges)) continue
      if (tile.retryAt > now) continue
      this.pending = { id: ++this.serial, tile }
      return { kind: 'trees', id: this.serial, x: tile.x, z: tile.z, size: TREE_TILE }
    }
  }

  /** Share a sector maker without feeding a tile reply to its column handler.
   * A recycled worker cannot answer, so bound the port lifetime too. */
  request(worker: Worker, receive: (answer: TreeAnswer, accepted: boolean) => void): boolean {
    const ask = this.nextRequest()
    if (!ask) return false
    const { port1, port2 } = new MessageChannel()
    let done = false
    const finish = (answer: TreeAnswer) => {
      if (done) return
      done = true
      clearTimeout(timeout)
      port1.onmessage = null
      port1.close()
      receive(answer, this.hear(answer))
    }
    const timeout = setTimeout(() => finish({ kind: 'trees', id: ask.id, failed: 'Tree tile timed out' }), 10000)
    port1.onmessage = (event: MessageEvent<TreeAnswer>) => finish(event.data)
    try {
      worker.postMessage({ ...ask, reply: port2 }, [port2])
    } catch (error) {
      port2.close()
      finish({ kind: 'trees', id: ask.id, failed: String(error) })
    }
    return true
  }

  hear(answer: TreeAnswer, now = performance.now()): boolean {
    if (answer.id !== this.pending?.id) return false
    const { tile } = this.pending
    this.pending = undefined
    if (!this.tiles.includes(tile)) return false
    if ('unavailable' in answer) this.unavailable = true
    if (!('words' in answer)) {
      tile.retryAt = now + 1000
      return false
    }
    const next = load(tile, answer.words)
    if (tile.loaded) carry(tile.loaded, next)
    tile.loaded = next
    this.trim()
    if (this.fallen.trees.size) this.hearFallen()
    else this.select()
    this.invalidate()
    return !!tile.loaded
  }

  /** What stands and what lies changed, or a tile came that may hold some of it. */
  private hearFallen() {
    const { trees } = this.fallen
    for (const [id, { tree }] of this.lying) if (trees.get(id) !== tree || !tree.piece) {
      // The same tree told again (its body was cut): its mesh goes on with the new piece.
      const now = trees.get(id), lie = this.lying.get(id)!
      if (now?.piece) { lie.tree = now; lie.drawn = false }
      else this.lying.delete(id)
    }
    for (const { loaded } of this.tiles) {
      if (!loaded) continue
      for (const tree of loaded.trees) {
        if (tree.hedge) continue
        const down = trees.get(tree.id)
        tree.down = !!down
        if (!down?.piece || this.lying.has(tree.id) || this.lying.size >= MAX_DOWN) continue
        const masks = new Uint32Array((tree.end - tree.start) / TREE_STRIDE)
        for (let r = 0; r < masks.length; r++) masks[r] = loaded.tears.get(tree.start + r * TREE_STRIDE)?.mask ?? INTACT
        this.lying.set(tree.id, {
          tree: down, words: loaded.words.slice(tree.start, tree.end), masks, selected: false, was: new Float64Array(7), drawn: false,
        })
      }
    }
    this.select()
    this.invalidate()
  }

  /** The nearest-first step of a hedge lobe, or -1 if it is not to be drawn. */
  private hedgeStep(words: Int32Array, tree: Tree): number {
    if (tree.hidden) return -1
    const dx = words[tree.start + 2] / SCALE - this.eyeX, dz = words[tree.start + 4] / SCALE - this.eyeZ
    const d2 = dx * dx + dz * dz, reach2 = this.budget.hedgeReach ** 2
    return d2 > reach2 ? -1 : Math.min(BINS - 1, Math.floor(d2 / reach2 * BINS))
  }

  private select() {
    // Past the hedge cap the nearest lobes win, whatever order their tile lists them in.
    const bins = this.bins.fill(0)
    for (const { loaded } of this.tiles) {
      if (!loaded) continue
      for (const tree of loaded.trees) {
        if (!tree.hedge) continue
        const step = this.hedgeStep(loaded.words, tree)
        if (step >= 0) bins[step] += (tree.end - tree.start) / TREE_STRIDE
      }
    }
    let whole = 0, room: number = this.budget.hedges
    while (whole < BINS && bins[whole] <= room) room -= bins[whole++]
    let roots = 0, records = 0
    // What lies comes first: there is little of it, and it is what moves. It is a mesh only where meshes do not dissolve:
    // unlike a tree that stands it has no cells under it. A body of two trees is drawn as both or neither.
    for (const lie of this.lying.values()) {
      const { pos } = lie.tree.piece!, n = lie.masks.length
      const near = (pos[0] - this.eyeX) ** 2 + (pos[2] - this.eyeZ) ** 2 <= (this.budget.reach - TREE_FADE) ** 2
      const selected = near && roots < this.budget.trees && records + n <= this.budget.lobes
      if (selected) { roots++; records += n }
      if (lie.selected !== selected) this.invalidate()
      lie.selected = selected
    }
    for (const lie of this.lying.values()) {
      if (!lie.selected || !this.partOfCells(lie.tree.body)) continue
      lie.selected = false
      this.invalidate()
    }
    for (const lie of this.lying.values()) if (lie.tree.shown !== lie.selected) this.fallen.show(lie.tree, lie.selected)
    for (const { loaded } of this.tiles) {
      if (!loaded) continue
      const w = loaded.words
      for (const tree of loaded.trees) {
        const n = (tree.end - tree.start) / TREE_STRIDE
        let selected: boolean
        if (tree.hedge) {
          const step = this.hedgeStep(w, tree)
          selected = step >= 0 && (step < whole || (step === whole && n <= room))
          if (selected && step === whole) room -= n
        } else {
          const dx = w[tree.start + 2] / SCALE - this.eyeX, dz = w[tree.start + 4] / SCALE - this.eyeZ
          const room = !tree.hidden && roots < this.budget.trees && records + n <= this.budget.lobes &&
            dx * dx + dz * dz <= this.budget.reach ** 2
          selected = room && !tree.down
          const stub = room && tree.down && (w[tree.start + 1] & 255) === 1 ? this.fallen.trees.get(tree.id)?.stump ?? 0 : 0
          if (selected) { roots++; records += n } else if (stub) { roots++; records++ }
          if (tree.stub !== stub) this.invalidate()
          tree.stub = stub
        }
        if (tree.selected !== selected) this.invalidate()
        tree.selected = selected
      }
    }
  }

  /** Whether a body is also of a tree whose mesh is not drawn: then its cells are. */
  private partOfCells(body: number): boolean {
    for (const tree of this.fallen.trees.values()) if (tree.body === body && !this.lying.get(tree.id)?.selected) return true
    return false
  }

  private hide(id: number, hidden: boolean) {
    for (const { loaded } of this.tiles) {
      if (!loaded) continue
      for (const tree of loaded.trees) {
        if (tree.id !== (id >>> 0)) continue
        tree.hidden = hidden
        this.select()
        return
      }
    }
  }
  hideTree(id: number) { this.hide(id, true) }
  restoreTree(id: number) { this.hide(id, false) }

  /** Integer world leaf cell. Pass false when the authoritative edit set restores it. */
  editLeaf(x: number, y: number, z: number, erase = true) {
    if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(z)) throw new RangeError('Leaf cell')
    for (const { loaded } of this.tiles) {
      if (!loaded || x < loaded.minX || x > loaded.maxX || z < loaded.minZ || z > loaded.maxZ) continue
      const w = loaded.words
      for (let i = 0; i < loaded.treeWords; i += TREE_STRIDE) {
        if ((w[i + 1] & 255) !== 1 && editCrown(loaded, i, x, y, z, erase)) this.invalidate()
      }
      // A tile can hold thousands of small hedge lobes: ask only those over this cell.
      for (const i of loaded.bins.get(binKey(Math.floor(x / HEDGE_BIN), Math.floor(z / HEDGE_BIN))) ?? []) {
        if (editCrown(loaded, i, x, y, z, erase)) this.invalidate()
      }
    }
  }

  /** Three vec4s per instance: relative xyz + yaw in turns, extents + u32
   * mask, u32 id/meta/seed/kinds. Stem rz is lean. Upload count * 48 bytes.
   * The returned revision is stable until the packed contents change. */
  pack(): number {
    if (!this.dirty) return this.revision
    this.anchorX = this.gridX || 0
    this.anchorZ = this.gridZ || 0
    for (const group of this.groups) group.count = 0
    for (const { loaded } of this.tiles) {
      if (!loaded) continue
      for (const tree of loaded.trees) if (tree.selected) {
        for (let i = tree.start; i < tree.end; i += TREE_STRIDE) this.groups[family(loaded.words[i + 1])].count++
      } else if (tree.stub) this.groups[family(loaded.words[tree.start + 1])].count++
    }
    this.posed.length = 0
    for (const lie of this.lying.values()) if (lie.selected) {
      this.posed.push(lie)
      for (let i = 0; i < lie.words.length; i += TREE_STRIDE) this.groups[family(lie.words[i + 1])].count++
    }
    this.count = 0
    for (const group of this.groups) {
      group.first = this.count
      this.count += group.count
      group.count = 0
    }
    const f = this.floats
    for (const { loaded } of this.tiles) {
      if (!loaded) continue
      const w = loaded.words
      loaded.slots.fill(-1)
      for (const tree of loaded.trees) {
        if (tree.selected) {
          for (let i = tree.start; i < tree.end; i += TREE_STRIDE) {
            loaded.slots[i / TREE_STRIDE] = this.put(w, i, tree.id, loaded.tears.get(i)?.mask ?? INTACT, this.anchorX, 0, this.anchorZ)
          }
        } else if (tree.down) {
          loaded.slots.fill(DOWN_SLOT, tree.start / TREE_STRIDE, tree.end / TREE_STRIDE)
          if (tree.stub) {
            const j = this.put(w, tree.start, tree.id, INTACT, this.anchorX, 0, this.anchorZ) * INSTANCE_WORDS
            f[j + 5] = tree.stub + 1 // up to the top of its last cell
            f[j + 6] = 0
          }
        }
      }
    }
    for (let row = 0; row < this.posed.length; row++) {
      const { tree, words, masks } = this.posed[row], { low, com } = tree.piece!.born
      for (let i = 0; i < words.length; i += TREE_STRIDE) {
        const j = this.put(words, i, row, masks[i / TREE_STRIDE], low[0] + com[0], low[1] + com[1], low[2] + com[2]) * INSTANCE_WORDS
        this.uints[j + 9] |= POSED
        if ((words[i + 1] & 255) !== 1) continue
        // The stem goes from where it was parted, as thick and as far over as it was there.
        const high = f[j + 5], u = Math.min(0.95, Math.max(0, tree.cut) / high), lean = f[j + 6]
        const tip = family(words[i + 1]) === 8 ? STEM_TIP.palm : STEM_TIP.other
        const angle = f[j + 3] * 2 * Math.PI
        f[j] += Math.cos(angle) * lean * u * u
        f[j + 1] += high * u
        f[j + 2] += Math.sin(angle) * lean * u * u
        f[j + 4] *= 1 - (1 - tip) * u
        f[j + 5] = high * (1 - u)
        f[j + 6] = lean * (1 - u * u)
      }
    }
    this.dirty = false
    return ++this.revision
  }

  /** Writes a record as the next instance of its group, its place counted from here, and returns its slot. */
  private put(w: Int32Array, i: number, id: number, mask: number, fromX: number, fromY: number, fromZ: number): number {
    const f = this.floats, u = this.uints, group = this.groups[family(w[i + 1])]
    const slot = group.first + group.count++, j = slot * INSTANCE_WORDS
    f[j] = (w[i + 2] - fromX * SCALE) / SCALE
    f[j + 1] = (w[i + 3] - fromY * SCALE) / SCALE
    f[j + 2] = (w[i + 4] - fromZ * SCALE) / SCALE
    f[j + 3] = (w[i + 8] & 65535) / TURN
    f[j + 4] = w[i + 5] / SCALE
    f[j + 5] = w[i + 6] / SCALE
    f[j + 6] = w[i + 7] / SCALE
    u[j + 7] = mask
    u[j + 8] = id
    u[j + 9] = w[i + 1]
    u[j + 10] = w[i + 9]
    u[j + 11] = w[i + 10]
    return slot
  }

  /** Where the body of a `POSED` instance is, by its row. */
  poseAt(row: number): readonly [number, number, number] | null { return this.posed[row]?.tree.piece?.pos ?? null }

  /**
   * Writes a row for each packed tree that lies, `POSE_FLOATS` each: where its body is drawn now, from this eye, and where
   * it was drawn when this was last asked, from the eye there was then. Returns how many. Allocates nothing: it is asked
   * every frame, and is all a body that moves costs.
   */
  writePoses(out: Float32Array, at: number, eye: readonly number[], eyeWas: readonly number[] | null): number {
    for (let row = 0; row < this.posed.length; row++) {
      const lie = this.posed[row], { pos, rot } = lie.tree.piece!, was = lie.was, j = at + row * POSE_FLOATS
      const known = lie.drawn && eyeWas !== null, from = known ? eyeWas : eye
      for (let a = 0; a < 3; a++) {
        out[j + a] = pos[a] - eye[a]
        out[j + 8 + a] = (known ? was[a] : pos[a]) - from[a]
        was[a] = pos[a]
      }
      for (let a = 0; a < 4; a++) {
        out[j + 4 + a] = rot[a]
        out[j + 12 + a] = known ? was[3 + a] : rot[a]
        was[3 + a] = rot[a]
      }
      out[j + 3] = out[j + 11] = 0
      lie.drawn = true
    }
    return this.posed.length
  }

  /**
   * Writes a box for each drawn trunk or palm stem within 110 m of the eye, the nearest `maxBoxes` at most and in no
   * order, and returns how many. World cells, `TRUNK_BOX_FLOATS` a box. A leaning palm's box runs from its foot to its
   * tip. Allocates nothing: it is asked every frame.
   */
  writeTrunkShadowBoxes(eyeX: number, eyeZ: number, out: Float32Array, maxBoxes: number = this.trunkShadows): number {
    const cap = Math.min(maxBoxes, this.trunkShadows, Math.floor(out.length / TRUNK_BOX_FLOATS))
    if (cap <= 0) return 0
    const far = this.trunkFar, reach = TRUNK_SHADOWS.reach
    let n = 0, last = 0 // `last` is the farthest of a full set
    for (const { loaded } of this.tiles) {
      if (!loaded || eyeX < loaded.x - reach || eyeX > loaded.x + TREE_TILE + reach ||
        eyeZ < loaded.z - reach || eyeZ > loaded.z + TREE_TILE + reach) continue
      const w = loaded.words
      for (const tree of loaded.trees) {
        const i = tree.start
        // A tree's stem comes first. One rooted in a road has none.
        if (tree.hedge || !tree.selected || (w[i + 1] & 255) !== 1) continue
        const x = w[i + 2] / SCALE, z = w[i + 4] / SCALE
        const d2 = (x - eyeX) ** 2 + (z - eyeZ) ** 2
        if (d2 > reach * reach || (n === cap && d2 >= far[last])) continue
        const slot = n < cap ? n++ : last, j = slot * TRUNK_BOX_FLOATS
        far[slot] = d2
        const y = w[i + 3] / SCALE, r = w[i + 5] / SCALE, high = w[i + 6] / SCALE, lean = w[i + 7] / SCALE
        const angle = (w[i + 8] & 65535) * (2 * Math.PI / TURN)
        const dx = Math.cos(angle) * lean, dz = Math.sin(angle) * lean, long = Math.hypot(high, lean)
        out[j] = x + dx / 2
        out[j + 1] = y + high / 2
        out[j + 2] = z + dz / 2
        out[j + 3] = out[j + 5] = r
        out[j + 4] = long / 2
        // The shortest turn from straight up to foot-to-tip: (up × way, 1 + up · way), made a unit.
        const qw = 1 + high / long, turn = Math.hypot(dx / long, dz / long, qw)
        out[j + 6] = dz / long / turn
        out[j + 7] = 0
        out[j + 8] = -dx / long / turn
        out[j + 9] = qw / turn
        if (n === cap) {
          last = 0
          for (let k = 1; k < cap; k++) if (far[k] > far[last]) last = k
        }
      }
    }
    return n
  }

  /** Adds the trunks' boxes to the moving shadows of this frame until that map has no room, and returns how many went in. */
  castTrunkShadows(into: Pick<DynamicShadows, 'addBoxCasterRaw'>, eyeX: number, eyeZ: number): number {
    const b = this.trunkBoxes, n = this.writeTrunkShadowBoxes(eyeX, eyeZ, b)
    for (let k = 0; k < n; k++) {
      const j = k * TRUNK_BOX_FLOATS
      if (!into.addBoxCasterRaw(b[j], b[j + 1], b[j + 2], b[j + 3], b[j + 4], b[j + 5], b[j + 6], b[j + 7], b[j + 8], b[j + 9])) return k
    }
    return n
  }

  /** A stale upload must never veil a newly loaded or evicted crown. */
  markUploaded(revision: number) {
    if (this.dirty || revision !== this.revision || this.readyTiles.size) return
    for (const { key, loaded } of this.tiles) {
      if (loaded?.trees.some(t => t.selected || t.down)) this.readyTiles.set(key, loaded)
    }
  }
  uploaded(tile: string) { return this.readyTiles.has(tile) }

  stats() {
    let trees = 0, hedges = 0, records = 0, tears = 0, hidden = 0, down = 0
    for (const { loaded } of this.tiles) {
      if (!loaded) continue
      records += loaded.slots.length
      tears += loaded.tears.size
      for (const tree of loaded.trees) {
        if (tree.hedge) hedges += (tree.end - tree.start) / TREE_STRIDE
        else trees++
        if (tree.hidden) hidden++
        if (tree.down) down++
      }
    }
    return { tiles: this.tiles.length, trees, hedges, records, tears, hidden, down, lying: this.lying.size, instances: this.count, bytes: this.uints.byteLength }
  }
}
