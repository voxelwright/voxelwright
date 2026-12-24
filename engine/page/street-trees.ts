// Surveyed trees (#2647). World units here and at the worker boundary are 10 cm cells.
import { lobeMesh, palmMesh, VERTEX_WORDS, type LobeForm, type PalmForm } from './street-tree-mesh.ts'

export const TREE_STRIDE = 12 // bay/trees.rs TreeWire
export const INSTANCE_WORDS = 12
export const TREE_TILE = 500
export const TREE_BUDGETS = {
  desktop: { reach: 2600, trees: 1280, instances: 8192 },
  phone: { reach: 1200, trees: 320, instances: 1536 },
} as const
export type TreeAsk = { kind: 'trees'; id: number; x: number; z: number; size: number }
export type TreeAnswer = { kind: 'trees'; id: number } & (
  | { words: Int32Array<ArrayBuffer> } | { unavailable: true } | { lacking: true } | { failed: string }
)

const forms = ['broadleaf', 'plane', 'ficus', 'gum', 'cypress', 'fan', 'feather', 'shrub'] as const
const parts = ['stem', 'lobe', 'palm'] as const
const SCALE = 32, TURN = 65536, INTACT = 0xffffffff
const families = ['broadleaf', 'plane', 'ficus', 'gum', 'cypress', 'fan', 'feather', 'stem', 'palmStem'] as const
type Crown = LobeForm | PalmForm
function family(meta: number): number {
  const form = (meta >>> 8) & 255
  if ((meta & 255) === 1) return form === 5 || form === 6 ? 8 : 7
  return form === 7 ? 0 : form // shrubs share the broadleaf template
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
type Tree = { id: number; start: number; end: number; hidden: boolean; selected: boolean }
/** Only slots >= 0 are uploaded. A5 can read the original veil bounds with treeWire(words, i). */
export type ReadyTreeTile = { x: number; z: number; words: Int32Array; slots: Int32Array }
type Loaded = ReadyTreeTile & {
  trees: Tree[]
  tears: Map<number, Tear>
  minX: number; minZ: number; maxX: number; maxZ: number
}
type Tile = {
  x: number; z: number; key: string; distance: number
  records: number; roots: number; loaded?: Loaded; retryAt: number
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
  const angle = (w[i + 8] & 65535) * (2 * Math.PI / TURN), cos = Math.cos(angle), sin = Math.sin(angle)
  const before = tear?.mask ?? INTACT
  for (let c = 0; c < 32; c++) {
    const u = rx * xyz[3 * c], v = rz * xyz[3 * c + 2]
    const a = Math.floor(u * cos - v * sin - dx)
    const b = Math.floor(ry * xyz[3 * c + 1] - dy)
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

function load(tile: Tile, words: Int32Array): Loaded {
  if (words.length % TREE_STRIDE) throw new RangeError('Truncated TreeWire')
  const trees: Tree[] = []
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity
  for (let i = 0; i < words.length; i += TREE_STRIDE) {
    const id = words[i] >>> 0, meta = words[i + 1]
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
    }
    const last = trees.at(-1)
    if (last?.id === id) last.end += TREE_STRIDE
    else trees.push({ id, start: i, end: i + TREE_STRIDE, hidden: false, selected: false })
  }
  tile.records = words.length / TREE_STRIDE
  tile.roots = trees.length
  return { x: tile.x, z: tile.z, words, trees, minX, minZ, maxX, maxZ, slots: new Int32Array(tile.records), tears: new Map() }
}

/** Pull one tile at a time on an idle maker. Deliver its reply to hear(), then
 * replay persistent world edits for that tile before pack(). All local state
 * (including hides and damage) belongs to the tile and dies on eviction. */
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
  anchorX = 0
  anchorZ = 0
  count = 0

  constructor(tier: keyof typeof TREE_BUDGETS) {
    this.budget = TREE_BUDGETS[tier]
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
          const tile = old.get(key) ?? { x: tx * side, z: tz * side, key, records: 0, roots: 0, distance: 0, retryAt: 0 }
          tile.distance = dx * dx + dz * dz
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
  private trim() {
    let roots = 0, records = 0
    this.limit = this.tiles.length
    for (let i = 0; i < this.tiles.length; i++) {
      const tile = this.tiles[i]
      roots += tile.roots
      records += tile.records
      if (roots > 2 * this.budget.trees || records > 2 * this.budget.instances) {
        this.limit = Math.min(this.limit, i)
        tile.loaded = undefined
      }
    }
  }

  nextRequest(now = performance.now()): TreeAsk | undefined {
    if (this.pending || this.unavailable) return
    for (let i = 0; i < this.limit; i++) {
      const tile = this.tiles[i]
      if (tile.loaded || tile.retryAt > now) continue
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
    tile.loaded = load(tile, answer.words)
    this.trim()
    this.select()
    this.invalidate()
    return !!tile.loaded
  }

  private select() {
    let roots = 0, records = 0
    for (const { loaded } of this.tiles) {
      if (!loaded) continue
      const w = loaded.words
      for (const tree of loaded.trees) {
        const n = (tree.end - tree.start) / TREE_STRIDE
        const dx = w[tree.start + 2] / SCALE - this.eyeX, dz = w[tree.start + 4] / SCALE - this.eyeZ
        const selected = !tree.hidden && roots < this.budget.trees && records + n <= this.budget.instances &&
          dx * dx + dz * dz <= this.budget.reach ** 2
        if (tree.selected !== selected) this.invalidate()
        tree.selected = selected
        if (selected) { roots++; records += n }
      }
    }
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
      for (let i = 0; i < w.length; i += TREE_STRIDE) {
        if ((w[i + 1] & 255) !== 1 && editCrown(loaded, i, x, y, z, erase)) this.invalidate()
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
      }
    }
    this.count = 0
    for (const group of this.groups) {
      group.first = this.count
      this.count += group.count
      group.count = 0
    }
    const f = this.floats, u = this.uints
    for (const { loaded } of this.tiles) {
      if (!loaded) continue
      const w = loaded.words
      loaded.slots.fill(-1)
      for (const tree of loaded.trees) if (tree.selected) {
        for (let i = tree.start; i < tree.end; i += TREE_STRIDE) {
          const group = this.groups[family(w[i + 1])]
          const slot = group.first + group.count++, j = slot * INSTANCE_WORDS
          loaded.slots[i / TREE_STRIDE] = slot
          f[j] = (w[i + 2] - this.anchorX * SCALE) / SCALE
          f[j + 1] = w[i + 3] / SCALE
          f[j + 2] = (w[i + 4] - this.anchorZ * SCALE) / SCALE
          f[j + 3] = (w[i + 8] & 65535) / TURN
          f[j + 4] = w[i + 5] / SCALE
          f[j + 5] = w[i + 6] / SCALE
          f[j + 6] = w[i + 7] / SCALE
          u[j + 7] = loaded.tears.get(i)?.mask ?? INTACT
          u[j + 8] = tree.id
          u[j + 9] = w[i + 1]
          u[j + 10] = w[i + 9]
          u[j + 11] = w[i + 10]
        }
      }
    }
    this.dirty = false
    return ++this.revision
  }

  /** A stale upload must never veil a newly loaded or evicted crown. */
  markUploaded(revision: number) {
    if (this.dirty || revision !== this.revision || this.readyTiles.size) return
    for (const { key, loaded } of this.tiles) {
      if (loaded?.trees.some(t => t.selected)) this.readyTiles.set(key, loaded)
    }
  }
  uploaded(tile: string) { return this.readyTiles.has(tile) }

  stats() {
    let trees = 0, records = 0, tears = 0, hidden = 0
    for (const { loaded } of this.tiles) {
      if (!loaded) continue
      trees += loaded.trees.length
      records += loaded.slots.length
      tears += loaded.tears.size
      for (const tree of loaded.trees) if (tree.hidden) hidden++
    }
    return { tiles: this.tiles.length, trees, records, tears, hidden, instances: this.count, bytes: this.uints.byteLength }
  }
}
