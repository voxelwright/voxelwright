// Allocation-free, typed-array 2D spatial hash grid for city-scale vehicle and pedestrian
// proximity queries (#1497 Unit 2). Eliminates O(N^2) traffic/obstacle/pedestrian scans.

const HASH_X = 73856093
const HASH_Z = 19349663

function nextPowerOfTwo(n: number): number {
  let p = 16
  while (p < n) p <<= 1
  return p
}

/**
 * Cache-friendly 2D uniform spatial hash grid backed by flat typed arrays.
 *
 * - `clear()` is O(1) via monotonic stamp bump (no `fill(-1)` sweep across buckets).
 * - `insertPoint`, `insertCircle`, and `insertAabb` are zero-allocation once warm.
 * - `queryAabb` and `queryRadius` deduplicate multi-cell items in O(1) using an item stamp
 *   and write results into a caller-supplied scratch array with zero GC pressure.
 */
export class SpatialHashGrid {
  readonly cellSize: number
  private readonly invCellSize: number
  private readonly tableSize: number
  private readonly tableMask: number
  private readonly bucketHead: Int32Array
  private readonly bucketStamp: Uint32Array
  private nodeItem: Int32Array
  private nodeNext: Int32Array
  private itemStamp: Uint32Array
  private clearStamp = 1
  private queryStamp = 1
  private nodeCount = 0
  private _itemCount = 0
  private readonly oversizedItems: { id: number; minX: number; minZ: number; maxX: number; maxZ: number }[] = []

  constructor(cellSize: number, bucketCount = 4096, initialNodeCapacity = 1024, initialItemCapacity = 1024) {
    if (!Number.isFinite(cellSize) || cellSize <= 0) {
      throw new Error(`SpatialHashGrid cellSize must be finite > 0, got ${cellSize}`)
    }
    this.cellSize = cellSize
    this.invCellSize = 1 / cellSize
    this.tableSize = nextPowerOfTwo(Math.max(16, bucketCount))
    this.tableMask = this.tableSize - 1
    this.bucketHead = new Int32Array(this.tableSize)
    this.bucketStamp = new Uint32Array(this.tableSize)
    const nodeCap = nextPowerOfTwo(Math.max(16, initialNodeCapacity))
    this.nodeItem = new Int32Array(nodeCap)
    this.nodeNext = new Int32Array(nodeCap)
    const itemCap = nextPowerOfTwo(Math.max(16, initialItemCapacity))
    this.itemStamp = new Uint32Array(itemCap)
  }

  get itemCount(): number {
    return this._itemCount
  }

  get entryCount(): number {
    return this.nodeCount
  }

  /** O(1) reset between frames (zero bucket sweeps unless the 32-bit stamp wraps). */
  clear(): void {
    this.nodeCount = 0
    this._itemCount = 0
    this.oversizedItems.length = 0
    const next = (this.clearStamp + 1) >>> 0
    if (next === 0) {
      this.bucketStamp.fill(0)
      this.clearStamp = 1
    } else {
      this.clearStamp = next
    }
  }

  /** Inserts a single point item into its containing cell. `itemId` must be a non-negative integer. */
  insertPoint(itemId: number, x: number, z: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return
    const gx = Math.floor(x * this.invCellSize)
    const gz = Math.floor(z * this.invCellSize)
    this.ensureItemCapacity(itemId)
    this.pushNode(gx, gz, itemId)
    this._itemCount++
  }

  /** Inserts an item covering `[x - radius, x + radius] x [z - radius, z + radius]`. */
  insertCircle(itemId: number, x: number, z: number, radius: number): void {
    const r = radius > 0 && Number.isFinite(radius) ? radius : 0
    this.insertAabb(itemId, x - r, z - r, x + r, z + r)
  }

  /** Inserts an item into every cell overlapped by `[minX, maxX] x [minZ, maxZ]`. */
  insertAabb(itemId: number, minX: number, minZ: number, maxX: number, maxZ: number): void {
    if (!Number.isFinite(minX) || !Number.isFinite(minZ) || !Number.isFinite(maxX) || !Number.isFinite(maxZ)) return
    const gx0 = Math.floor(minX * this.invCellSize)
    const gx1 = Math.floor(maxX * this.invCellSize)
    const gz0 = Math.floor(minZ * this.invCellSize)
    const gz1 = Math.floor(maxZ * this.invCellSize)
    this.ensureItemCapacity(itemId)
    // Oversized AABBs (> 64 cells on either axis) go into a small fallback list checked by exact AABB overlap
    // during queryAabb, avoiding cell-grid flood while preserving 100% query accuracy on edges.
    const spanX = gx1 - gx0
    const spanZ = gz1 - gz0
    if (spanX < 0 || spanZ < 0) return
    if (spanX > 64 || spanZ > 64) {
      this.oversizedItems.push({ id: itemId, minX, minZ, maxX, maxZ })
      this._itemCount++
      return
    }
    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gz = gz0; gz <= gz1; gz++) {
        this.pushNode(gx, gz, itemId)
      }
    }
    this._itemCount++
  }

  /**
   * Queries all unique item IDs in cells overlapping `[x - radius, x + radius] x [z - radius, z + radius]`.
   * Writes over what `out` held and returns `out.length`. Zero allocations.
   */
  queryRadius(x: number, z: number, radius: number, out: number[]): number {
    const r = radius > 0 && Number.isFinite(radius) ? radius : 0
    return this.queryAabb(x - r, z - r, x + r, z + r, out)
  }

  /**
   * Queries all unique item IDs in cells overlapping `[minX, maxX] x [minZ, maxZ]`.
   * Writes over what `out` held and returns `out.length`. Zero allocations.
   */
  queryAabb(minX: number, minZ: number, maxX: number, maxZ: number, out: number[]): number {
    if (this.nodeCount === 0 && this.oversizedItems.length === 0) return (out.length = 0)
    if (!Number.isFinite(minX) || !Number.isFinite(minZ) || !Number.isFinite(maxX) || !Number.isFinite(maxZ)) return (out.length = 0)
    const gx0 = Math.floor(minX * this.invCellSize)
    const gx1 = Math.floor(maxX * this.invCellSize)
    const gz0 = Math.floor(minZ * this.invCellSize)
    const gz1 = Math.floor(maxZ * this.invCellSize)
    if (gx1 < gx0 || gz1 < gz0) return (out.length = 0)
    let found = 0

    let qStamp = (this.queryStamp + 1) >>> 0
    if (qStamp === 0) {
      this.itemStamp.fill(0)
      qStamp = 1
    }
    this.queryStamp = qStamp

    const iStamp = this.itemStamp
    if (this.nodeCount > 0) {
      const cStamp = this.clearStamp
      const mask = this.tableMask
      const bStamp = this.bucketStamp
      const bHead = this.bucketHead
      const nItem = this.nodeItem
      const nNext = this.nodeNext

      for (let gx = gx0; gx <= gx1; gx++) {
        const hx = Math.imul(gx, HASH_X)
        for (let gz = gz0; gz <= gz1; gz++) {
          const bucket = ((hx ^ Math.imul(gz, HASH_Z)) >>> 0) & mask
          if (bStamp[bucket] !== cStamp) continue
          let node = bHead[bucket]
          while (node >= 0) {
            const id = nItem[node]
            if (iStamp[id] !== qStamp) {
              iStamp[id] = qStamp
              out[found++] = id
            }
            node = nNext[node]
          }
        }
      }
    }
    const oversized = this.oversizedItems
    for (let i = 0; i < oversized.length; i++) {
      const ov = oversized[i]
      if (ov.maxX < minX || ov.minX > maxX || ov.maxZ < minZ || ov.minZ > maxZ) continue
      if (iStamp[ov.id] !== qStamp) {
        iStamp[ov.id] = qStamp
        out[found++] = ov.id
      }
    }
    // (Cut to length at the end: an array set to no length gives its store back, and every query would fill a new one.)
    if (out.length !== found) out.length = found
    return found
  }

  private pushNode(gx: number, gz: number, itemId: number): void {
    const idx = this.nodeCount
    if (idx >= this.nodeItem.length) {
      const nextCap = this.nodeItem.length << 1
      const nextItem = new Int32Array(nextCap)
      nextItem.set(this.nodeItem)
      this.nodeItem = nextItem
      const nextPtr = new Int32Array(nextCap)
      nextPtr.set(this.nodeNext)
      this.nodeNext = nextPtr
    }
    const bucket = ((Math.imul(gx, HASH_X) ^ Math.imul(gz, HASH_Z)) >>> 0) & this.tableMask
    this.nodeItem[idx] = itemId
    if (this.bucketStamp[bucket] === this.clearStamp) {
      this.nodeNext[idx] = this.bucketHead[bucket]
    } else {
      this.bucketStamp[bucket] = this.clearStamp
      this.nodeNext[idx] = -1
    }
    this.bucketHead[bucket] = idx
    this.nodeCount = idx + 1
  }

  private ensureItemCapacity(itemId: number): void {
    if (itemId < this.itemStamp.length) return
    const nextCap = nextPowerOfTwo(itemId + 1)
    const nextStamp = new Uint32Array(nextCap)
    nextStamp.set(this.itemStamp)
    this.itemStamp = nextStamp
  }
}
