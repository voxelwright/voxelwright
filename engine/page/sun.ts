// The sun's shadows, kept (#140). Tracing a ray towards the sun from every pixel was three
// quarters of a frame near the ground. Instead each box of the world has a map looking along
// the sun: for each of its texels, how far towards the sun the last solid thing on that line
// is. A lit point is one at least that far. A map is 16 x 16 tiles; a few tiles are drawn each
// frame, the nearest first, and a tile is drawn again when an edit touches its line or it has
// grown old. Where a tile is not yet drawn the shader asks the next coarser box's map, and traces
// a ray as before only where none has one.
//
// A tile is 4,096 rays that each go through everything up-sun of them, so tiles are what a frame
// with no time to spare can least afford more of (#73): whoever draws says how many this frame has
// room for (main.ts `sunRoom`).
//
// A map's texel is as wide as its box's cell, and a texel keeps its place in the world: the
// map wraps round as the camera moves, like the boxes themselves.
import type { Edit } from './edits.ts'
import { BUDGET } from './bay.ts'

export const SUN_TILE = 64
/** Sun shadow map texture side in texels (`512` or `1024`, capped by the 256-bit `drawn0`/`drawn1` tile mask). */
export let SUN_SIDE = Math.min(1024, BUDGET.sunSide)
/** Tiles each side of the camera's that a map covers: one fewer than half the ring each side, so none meets itself coming round. */
export let SUN_AROUND = ((SUN_SIDE / SUN_TILE) >> 1) - 1

/** Updates `SUN_SIDE` and `SUN_AROUND` before `marcher()` allocates `SunMaps` (#811). */
export function setSunSide(side: number): void {
  const clamped = side <= 512 ? 512 : 1024
  SUN_SIDE = clamped
  SUN_AROUND = ((clamped / SUN_TILE) >> 1) - 1
}

type V3 = readonly [number, number, number]
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const mod = (a: number, n: number) => ((a % n) + n) % n

export interface SunTile { level: number; slotX: number; slotY: number; tx: number; ty: number }

export class SunMaps {
  readonly side: number
  readonly tiles: number
  readonly around: number
  readonly texture: GPUTexture
  /** Every map, for the march to read. */
  readonly all: GPUTextureView
  /** One map, to draw into. */
  readonly layers: GPUTextureView[]
  /** Towards the sun, and two directions square to it and to each other: a map's across and up. */
  s: V3 = [0, 1, 0]
  u: V3 = [1, 0, 0]
  v: V3 = [0, 0, 1]
  /** Which tile of the world each slot holds (two numbers a slot), whether it is drawn, and when. */
  private held: Int32Array[]
  private drawn: Uint32Array[]
  /** Which drawn tiles an edit has since made wrong: used as they are until drawn again, which is soon. */
  private wrong: Uint32Array[]
  private when: Float64Array[]
  private readonly tileMask: number
  private readonly wantRank: Float64Array
  private readonly wantData: Int32Array
  private readonly wrongRank = new Float64Array(2)
  private readonly wrongData = new Int32Array(10)
  private readonly agedRank = new Float64Array(2)
  private readonly agedData = new Int32Array(10)
  private clock = 0
  private levels: number
  /** How many tiles round the eye are not drawn yet, as of the last plan; and how many are drawn but wrong since an edit. */
  undrawn = 0
  spoiled = 0

  constructor(device: GPUDevice, levels: number, sun: V3, side = SUN_SIDE) {
    this.levels = levels
    this.side = side <= 512 ? 512 : 1024
    this.tiles = this.side / SUN_TILE
    this.tileMask = this.tiles - 1
    this.around = (this.tiles >> 1) - 1
    // Pre-allocated top-K buffers for `plan()`: `tiles` is always 8 or 16 (power of two).
    this.wantRank = new Float64Array(16)
    this.wantData = new Int32Array(16 * 5)
    this.texture = device.createTexture({ label: 'sun maps', size: [this.side, this.side, levels], format: 'r32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST })
    this.all = this.texture.createView({ dimension: '2d-array' })
    this.layers = Array.from({ length: levels }, (_, i) => this.texture.createView({ dimension: '2d', baseArrayLayer: i, arrayLayerCount: 1 }))
    this.held = Array.from({ length: levels }, () => new Int32Array(this.tiles * this.tiles * 2).fill(0x7fffffff))
    this.drawn = Array.from({ length: levels }, () => new Uint32Array(8))
    this.wrong = Array.from({ length: levels }, () => new Uint32Array(8))
    this.when = Array.from({ length: levels }, () => new Float64Array(this.tiles * this.tiles))
    this.turn(sun)
  }

  /** The light comes from somewhere else: the maps' two ways are set to it, and every tile is to be drawn again. */
  turn(sun: V3) {
    const length = Math.hypot(sun[0], sun[1], sun[2])
    // From where it already comes: the maps stand as they are (the hour set again, or maps taken over with their light, #264).
    if (Math.hypot(sun[0] / length - this.s[0], sun[1] / length - this.s[1], sun[2] / length - this.s[2]) < 1e-6) return
    this.s = [sun[0] / length, sun[1] / length, sun[2] / length]
    // Across: level, square to the sun. Up: square to both.
    const across = Math.max(1e-4, Math.hypot(this.s[2], this.s[0]))
    this.u = [this.s[2] / across, 0, -this.s[0] / across]
    this.v = [this.s[1] * this.u[2] - this.s[2] * this.u[1], this.s[2] * this.u[0] - this.s[0] * this.u[2], this.s[0] * this.u[1] - this.s[1] * this.u[0]]
    for (const h of this.held) h.fill(0x7fffffff)
    this.spoilAll()
  }

  /**
   * These maps and another's change places (#264, the portal: the two worlds they are of have changed places,
   * world.ts `trade`): the texels by way of a third texture, and what each knows of its tiles and its light.
   * Whoever binds either texture goes on reading the one it bound.
   */
  trade(other: SunMaps, device: GPUDevice) {
    const size = [this.side, this.side, this.levels], spare = device.createTexture({ size, format: 'r32float', usage: GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST })
    const encoder = device.createCommandEncoder()
    encoder.copyTextureToTexture({ texture: this.texture }, { texture: spare }, size)
    encoder.copyTextureToTexture({ texture: other.texture }, { texture: this.texture }, size)
    encoder.copyTextureToTexture({ texture: spare }, { texture: other.texture }, size)
    device.queue.submit([encoder.finish()])
    spare.destroy()
    const a = this as unknown as Record<string, unknown>, b = other as unknown as Record<string, unknown>
    for (const key of ['s', 'u', 'v', 'held', 'drawn', 'wrong', 'when', 'clock', 'undrawn', 'spoiled']) { const mine = a[key]; a[key] = b[key]; b[key] = mine }
  }

  private clear(level: number, slot: number) { this.drawn[level][slot >> 5] &= ~(1 << (slot & 31)); this.wrong[level][slot >> 5] &= ~(1 << (slot & 31)) }
  private isWrong(level: number, slot: number) { return (this.wrong[level][slot >> 5] >>> (slot & 31)) & 1 }
  private isDrawn(level: number, slot: number) { return (this.drawn[level][slot >> 5] >>> (slot & 31)) & 1 }

  /**
   * Moves each map to be round the eye (in the finest cells of the world) and says which tiles to draw now:
   * up to `most` that are not drawn, the finest and nearest first; then those an edit made wrong; then, while
   * there is room, tiles whose box has moved since they were drawn (all still used meanwhile), then the oldest one, so a tile
   * drawn while the world behind it was still being made does not stay wrong. `ready` is whether the
   * world is made enough to draw from, or the finest box from which it is (world.ts `wholeFrom`): a tile's lines go
   * through its own box and every coarser one, so the coarser maps are drawn while the finest boxes are still
   * being made (going fast they always are, #73).
   */
  plan(eye: V3, most: number, ready: boolean | number): SunTile[] {
    this.clock++
    const cap = most > 0 ? Math.floor(most) : 0
    const wantRank = cap <= this.wantRank.length ? this.wantRank : new Float64Array(cap)
    const wantData = cap <= this.wantRank.length ? this.wantData : new Int32Array(cap * 5)
    const wrongRank = this.wrongRank, wrongData = this.wrongData
    const agedRank = this.agedRank, agedData = this.agedData
    let wantCount = 0, wantTotal = 0, wrongCount = 0, agedCount = 0
    let hasOldest = false, oldestRank = Infinity, oldestLevel = 0, oldestSlotX = 0, oldestSlotY = 0, oldestTx = 0, oldestTy = 0
    let undrawn = 0, spoiled = 0
    const from = ready === true ? 0 : ready === false ? Infinity : ready
    const tiles = this.tiles, mask = this.tileMask, around = this.around
    const ex = eye[0], ey = eye[1], ez = eye[2]
    const ux = this.u[0], uy = this.u[1], uz = this.u[2]
    const vx = this.v[0], vy = this.v[1], vz = this.v[2]
    const eyeU = ex * ux + ey * uy + ez * uz
    const eyeV = ex * vx + ey * vy + ez * vz
    const insertTop = (ranks: Float64Array, data: Int32Array, count: number, limit: number, rank: number, level: number, slotX: number, slotY: number, tx: number, ty: number): number => {
      if (limit <= 0) return 0
      if (count === limit && rank >= ranks[count - 1]) return count
      let pos = count < limit ? count : limit - 1
      // Strict `<` keeps scan order on equal ranks, matching stable Array.prototype.sort.
      while (pos > 0 && rank < ranks[pos - 1]) {
        ranks[pos] = ranks[pos - 1]
        const dst = pos * 5, src = dst - 5
        data[dst] = data[src]; data[dst + 1] = data[src + 1]; data[dst + 2] = data[src + 2]; data[dst + 3] = data[src + 3]; data[dst + 4] = data[src + 4]
        pos--
      }
      ranks[pos] = rank
      const at = pos * 5
      data[at] = level; data[at + 1] = slotX; data[at + 2] = slotY; data[at + 3] = tx; data[at + 4] = ty
      return count < limit ? count + 1 : limit
    }
    for (let level = 0; level < this.levels; level++) {
      const invStep = 1 / ((1 << level) * SUN_TILE)
      const held = this.held[level], drawnBits = this.drawn[level], wrongBits = this.wrong[level], when = this.when[level]
      const cx = Math.floor(eyeU * invStep), cy = Math.floor(eyeV * invStep)
      const consider = level >= from && cap > 0
      const levelBias = level * 6
      for (let ty = cy - around; ty <= cy + around; ty++) {
        const slotY = ty & mask, row = tiles * slotY, dy = ty - cy, dy2 = dy * dy + levelBias
        for (let tx = cx - around; tx <= cx + around; tx++) {
          const slotX = tx & mask, slot = slotX + row, hOff = slot << 1
          const word = slot >> 5, bit = 1 << (slot & 31)
          if (held[hOff] !== tx || held[hOff + 1] !== ty) {
            held[hOff] = tx; held[hOff + 1] = ty
            drawnBits[word] &= ~bit; wrongBits[word] &= ~bit
          }
          const isDrawn = (drawnBits[word] & bit) !== 0
          const isWrong = isDrawn && (wrongBits[word] & bit) !== 0
          // (Counted before anything is left out: what is not drawn is not drawn, whoever may draw it.)
          if (!isDrawn) undrawn++
          else if (isWrong) spoiled++
          if (!consider) continue
          if (!isDrawn) {
            wantTotal++
            const dx = tx - cx
            wantCount = insertTop(wantRank, wantData, wantCount, cap, dx * dx + dy2, level, slotX, slotY, tx, ty)
          } else if (isWrong) {
            const dx = tx - cx
            wrongCount = insertTop(wrongRank, wrongData, wrongCount, 2, dx * dx + dy2, level, slotX, slotY, tx, ty)
          } else {
            const w = when[slot]
            if (w === 0) {
              const dx = tx - cx
              agedCount = insertTop(agedRank, agedData, agedCount, 2, dx * dx + dy2, level, slotX, slotY, tx, ty)
            } else if (!hasOldest || w < oldestRank) {
              hasOldest = true; oldestRank = w; oldestLevel = level; oldestSlotX = slotX; oldestSlotY = slotY; oldestTx = tx; oldestTy = ty
            }
          }
        }
      }
    }
    this.undrawn = undrawn
    this.spoiled = spoiled
    if (cap <= 0 || (!wantCount && !wrongCount && !agedCount && !hasOldest)) return []
    // A tile that is used meanwhile is not worth a frame's time: two of those a frame, each a pass of long rays.
    const limit = Math.min(cap, wantTotal + 2)
    const out: SunTile[] = []
    for (let i = 0; i < wantCount && out.length < limit; i++) {
      const a = i * 5
      out.push({ level: wantData[a], slotX: wantData[a + 1], slotY: wantData[a + 2], tx: wantData[a + 3], ty: wantData[a + 4] })
    }
    for (let i = 0; i < wrongCount && out.length < limit; i++) {
      const a = i * 5
      out.push({ level: wrongData[a], slotX: wrongData[a + 1], slotY: wrongData[a + 2], tx: wrongData[a + 3], ty: wrongData[a + 4] })
    }
    for (let i = 0; i < agedCount && out.length < limit; i++) {
      const a = i * 5
      out.push({ level: agedData[a], slotX: agedData[a + 1], slotY: agedData[a + 2], tx: agedData[a + 3], ty: agedData[a + 4] })
    }
    if (out.length < cap && hasOldest && this.clock - oldestRank > 600) {
      out.push({ level: oldestLevel, slotX: oldestSlotX, slotY: oldestSlotY, tx: oldestTx, ty: oldestTy })
    }
    for (let i = 0; i < out.length; i++) {
      const t = out[i]
      const slot = t.slotX + tiles * t.slotY
      this.drawn[t.level][slot >> 5] |= 1 << (slot & 31)
      this.wrong[t.level][slot >> 5] &= ~(1 << (slot & 31))
      this.when[t.level][slot] = this.clock
    }
    return out
  }

  /**
   * An edit changes what is on the sun's lines through it: every tile those lines cross is to be drawn again. It is
   * used as it is until then: a shadow a few frames late is not seen, and a street that burns is edited ten times a
   * second, which with its tiles thrown away had the shader tracing every shadow there (three times the march).
   */
  spoil(e: Pick<Edit, 'box'>) {
    // The ball round the edit's box: every line to the sun through it.
    const b = e.box, at: V3 = [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2], r = Math.hypot(b[3] - b[0], b[4] - b[1], b[5] - b[2]) / 2
    const u = dot(at, this.u), v = dot(at, this.v)
    for (let level = 0; level < this.levels; level++) {
      const size = (1 << level) * SUN_TILE, held = this.held[level]
      for (let ty = Math.floor((v - r) / size); ty <= Math.floor((v + r) / size); ty++) for (let tx = Math.floor((u - r) / size); tx <= Math.floor((u + r) / size); tx++) {
        const slot = mod(tx, this.tiles) + this.tiles * mod(ty, this.tiles)
        if (held[slot * 2] === tx && held[slot * 2 + 1] === ty && this.isDrawn(level, slot)) this.wrong[level][slot >> 5] |= 1 << (slot & 31)
      }
    }
  }

  /**
   * A box moved. A tile's line was followed from where it came into the box as the box then stood, so a
   * point the box has since come to hold, further from the sun than that, may be told it is lit when
   * something stands between. The box's tiles are drawn again as there is room, and used until then.
   */
  age(level: number) { this.when[level].fill(0) }

  /** Everything is to be drawn again: the world behind the maps changed wholesale. */
  spoilAll() { for (const d of this.drawn) d.fill(0); for (const w of this.wrong) w.fill(0) }

  /** Where a map's texels are counted from, for the shader: the anchor's place in the map, in texels, wrapped. And which tiles are drawn. */
  tell(level: number, anchor: V3): { base: [number, number]; drawn: Uint32Array } {
    const texel = 1 << level
    return { base: [mod(dot(anchor, this.u) / texel, this.side), mod(dot(anchor, this.v) / texel, this.side)], drawn: this.drawn[level] }
  }

  /** Where a tile's first texel's middle is from the anchor, across and up, in the finest cells. */
  corner(tile: SunTile, anchor: V3): [number, number] {
    const texel = 1 << tile.level
    return [(tile.tx * SUN_TILE + 0.5) * texel - dot(anchor, this.u), (tile.ty * SUN_TILE + 0.5) * texel - dot(anchor, this.v)]
  }

  /** Releases the GPU sun shadow texture array (#1495). */
  destroy(): void {
    try { this.texture.destroy() } catch { /* already destroyed or device lost */ }
  }
}
