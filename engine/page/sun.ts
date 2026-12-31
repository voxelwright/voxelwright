// The sun's shadows, kept (#140). Tracing a ray towards the sun from every pixel was three
// quarters of a frame near the ground. Instead each box of the world has a map looking along
// the sun: for each of its texels, how far towards the sun the last solid thing on that line
// is. A lit point is one at least that far. A map is 16 x 16 tiles; a few tiles are drawn each
// frame, the nearest first, and a tile is drawn again when an edit touches its line or it has
// grown old. Where a tile is not yet drawn the shader asks the next coarser box's map. Where
// none has one the place is lit until one does, or a ray is traced as before if the sun moves by itself (#1880, `traceSun`).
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
/**
 * A sun that goes by itself (#2447, a shared city's day): the shadows are drawn again once it has gone this far from where
 * they are of, and at once where it is further off than the other (the hour set, a page back from a long sleep). Radians.
 */
const FOLLOW_STEP = 0.022, FOLLOW_JUMP = 0.16
/** How many plans whole maps for the sun's new place wait for a box still being made, before they are taken as they are. */
const FOLLOW_WAIT = 600

export interface SunTile { level: number; slotX: number; slotY: number; tx: number; ty: number }
/** World-space AABB `[minX, minY, minZ, maxX, maxY, maxZ]` in finest 10 cm cells for moving shadow casters (#1776). */
export type SunDynamicBox = readonly [number, number, number, number, number, number]
/** Box-origin transition passed to `SunMaps.age` so only newly wrapped strip tiles are invalidated (#1617). */
export interface SunBoxShift {
  readonly oldOrigin: readonly [number, number, number]
  readonly newOrigin: readonly [number, number, number]
  readonly grid: readonly [number, number, number]
}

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
  /** High-priority drawn tiles dirtied by moving Dynamic SBV shadow casters (#1776). */
  private dynWrong: Uint32Array[]
  /** Previous frame's Dynamic SBV shadow tile footprint per level so moving shadows erase cleanly (#1776). */
  private prevDyn: Uint32Array[]
  private curDynScratch: Uint32Array[]
  private lastDynHash = 0
  private when: Float64Array[]
  /** Monotonic static-render generation per slot so Dynamic SBV clean-static cache detects fresh static draws (#1776). */
  private renderGen: Uint32Array[]
  private renderClock = 0
  /** Monotonic counter incremented on `trade()` so Dynamic SBV caches never restore stale pixels across world swaps (#1776). */
  tradeEpoch = 0
  private readonly tileMask: number
  private readonly wantRank: Float64Array
  private readonly wantData: Int32Array
  private readonly dynRank = new Float64Array(16)
  private readonly dynData = new Int32Array(16 * 5)
  private readonly wrongRank = new Float64Array(2)
  private readonly wrongData = new Int32Array(10)
  private readonly agedRank = new Float64Array(2)
  private readonly agedData = new Int32Array(10)
  private clock = 0
  private levels: number
  /** How many tiles round the eye are not drawn yet, as of the last plan; and how many are drawn but wrong since an edit. */
  undrawn = 0
  spoiled = 0
  /** How many tiles the last plan could have drawn and that were not drawn before it. */
  wanting = 0
  /** The maps of where the sun has gone since (`follow`), drawn beside these a few tiles a frame and taken whole; and whether any are being drawn. */
  ahead: SunMaps | null = null
  following = false
  /** Whether they are whole: what is drawn next is drawn by them (`take`). */
  whole = false
  private waited = 0
  /** Tiles aged by the most recent `age()` call (diagnostic for toroidal strip invalidation, #1617). */
  lastAged = 0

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
    this.dynWrong = Array.from({ length: levels }, () => new Uint32Array(8))
    this.prevDyn = Array.from({ length: levels }, () => new Uint32Array(8))
    this.curDynScratch = Array.from({ length: levels }, () => new Uint32Array(8))
    this.when = Array.from({ length: levels }, () => new Float64Array(this.tiles * this.tiles))
    this.renderGen = Array.from({ length: levels }, () => new Uint32Array(this.tiles * this.tiles))
    this.turn(sun)
  }

  /** The light comes from somewhere else: the maps' two ways are set to it, and every tile is to be drawn again. */
  turn(sun: V3) {
    const length = Math.hypot(sun[0], sun[1], sun[2])
    // From where it already comes: the maps stand as they are (the hour set again, or maps taken over with their light, #264).
    if (Math.hypot(sun[0] / length - this.s[0], sun[1] / length - this.s[1], sun[2] / length - this.s[2]) < 1e-6) return
    this.following = false
    this.s = [sun[0] / length, sun[1] / length, sun[2] / length]
    // Across: level, square to the sun. Up: square to both.
    const across = Math.max(1e-4, Math.hypot(this.s[2], this.s[0]))
    this.u = [this.s[2] / across, 0, -this.s[0] / across]
    this.v = [this.s[1] * this.u[2] - this.s[2] * this.u[1], this.s[2] * this.u[0] - this.s[0] * this.u[2], this.s[0] * this.u[1] - this.s[1] * this.u[0]]
    for (const h of this.held) h.fill(0x7fffffff)
    this.spoilAll()
  }

  /**
   * The sun has gone on a little by itself. Every shadow of the city drawn again would leave it with none for seconds
   * at each step, so these stay as they are while others are drawn for where the sun is now, and `take` changes them over.
   */
  follow(sun: V3, device: GPUDevice) {
    const length = Math.hypot(sun[0], sun[1], sun[2]), apart = Math.hypot(sun[0] / length - this.s[0], sun[1] / length - this.s[1], sun[2] / length - this.s[2])
    if (apart > FOLLOW_JUMP) return this.turn(sun)
    if (this.following || apart < FOLLOW_STEP) return
    if (!this.ahead) this.ahead = new SunMaps(device, this.levels, sun, this.side)
    else this.ahead.turn(sun)
    this.following = true
    this.whole = false
    this.waited = 0
  }
  /** Some more of the maps for the sun's new place is drawn, `drew` tiles by their last plan: `whole` once that is all that can be. */
  followed(drew: number) {
    const next = this.ahead
    if (this.following && next) this.whole = next.wanting <= drew && (next.undrawn - drew <= this.undrawn || ++this.waited > FOLLOW_WAIT)
  }
  /** Changes these maps for the ones drawn for the sun's new place: one copy, into the texture everyone has bound. */
  take(encoder: GPUCommandEncoder) {
    const next = this.ahead
    this.following = false
    if (!next) return
    encoder.copyTextureToTexture({ texture: next.texture }, { texture: this.texture }, [this.side, this.side, this.levels])
    this.change(next)
    this.tradeEpoch++
    this.lastDynHash = 0
  }
  /** What two sets of maps know of their tiles and their light changes places. */
  private change(other: SunMaps) {
    const a = this as unknown as Record<string, unknown>, b = other as unknown as Record<string, unknown>
    for (const key of ['s', 'u', 'v', 'held', 'drawn', 'wrong', 'dynWrong', 'prevDyn', 'lastDynHash', 'when', 'renderGen', 'renderClock', 'clock', 'undrawn', 'spoiled']) { const mine = a[key]; a[key] = b[key]; b[key] = mine }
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
    this.following = other.following = false
    this.change(other)
    // Bump tradeEpoch on both maps so Dynamic SBV static caches invalidate, and schedule any
    // transferred dynamic shadow overlays for clean static refresh (#1776).
    this.tradeEpoch++
    other.tradeEpoch++
    for (const map of [this, other]) {
      for (let L = 0; L < map.levels; L++) {
        for (let w = 0; w < 8; w++) {
          const prev = map.prevDyn[L][w] & map.drawn[L][w]
          if (prev !== 0) {
            map.dynWrong[L][w] |= prev
            map.prevDyn[L][w] = 0
          }
        }
      }
      map.lastDynHash = 0
    }
  }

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
    const dynRank = cap <= this.dynRank.length ? this.dynRank : new Float64Array(cap)
    const dynData = cap <= this.dynRank.length ? this.dynData : new Int32Array(cap * 5)
    const wrongRank = this.wrongRank, wrongData = this.wrongData
    const agedRank = this.agedRank, agedData = this.agedData
    let wantCount = 0, wantTotal = 0, dynCount = 0, wrongCount = 0, agedCount = 0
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
      const held = this.held[level], drawnBits = this.drawn[level], wrongBits = this.wrong[level], dynBits = this.dynWrong[level], when = this.when[level]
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
            drawnBits[word] &= ~bit; wrongBits[word] &= ~bit; dynBits[word] &= ~bit
            this.renderGen[level][slot] = 0
          }
          const isDrawn = (drawnBits[word] & bit) !== 0
          const isDynWrong = isDrawn && (dynBits[word] & bit) !== 0
          const isWrong = isDrawn && (wrongBits[word] & bit) !== 0
          // (Counted before anything is left out: what is not drawn is not drawn, whoever may draw it.)
          if (!isDrawn) undrawn++
          else if (isWrong || isDynWrong) spoiled++
          if (!consider) continue
          if (!isDrawn) {
            wantTotal++
            const dx = tx - cx
            wantCount = insertTop(wantRank, wantData, wantCount, cap, dx * dx + dy2, level, slotX, slotY, tx, ty)
          } else if (isDynWrong) {
            const dx = tx - cx
            dynCount = insertTop(dynRank, dynData, dynCount, cap, dx * dx + dy2, level, slotX, slotY, tx, ty)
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
    this.wanting = wantTotal
    if (cap <= 0 || (!wantCount && !dynCount && !wrongCount && !agedCount && !hasOldest)) return []
    // A tile that is used meanwhile is not worth a frame's time: two of those a frame, each a pass of long rays.
    // Moving Dynamic SBV shadow invalidations (`dynCount`) share budget without starving undrawn (`wantCount`)
    // or overdue (`wrongCount`/`agedCount`/600-frame `oldest`) tiles even when `cap === 1` (#1776).
    const limit = Math.min(cap, dynCount + wantTotal + 2)
    const oldestDue = hasOldest && this.clock - oldestRank > 600
    const out: SunTile[] = []
    let dynBudget = dynCount
    if (dynCount > 0) {
      if (wantCount > 0) {
        const reserveWant = Math.min(wantCount, Math.max(1, Math.ceil(limit / 2)))
        dynBudget = Math.min(dynCount, Math.max(0, limit - reserveWant))
      } else if (wrongCount > 0 || agedCount > 0 || oldestDue) {
        const reserveOverdue = limit >= 2 ? 1 : ((this.clock & 1) === 1 ? 1 : 0)
        dynBudget = Math.min(dynCount, Math.max(0, limit - reserveOverdue))
      }
    }
    for (let i = 0; i < dynBudget && out.length < limit; i++) {
      const a = i * 5
      out.push({ level: dynData[a], slotX: dynData[a + 1], slotY: dynData[a + 2], tx: dynData[a + 3], ty: dynData[a + 4] })
    }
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
    if (out.length < cap && oldestDue) {
      out.push({ level: oldestLevel, slotX: oldestSlotX, slotY: oldestSlotY, tx: oldestTx, ty: oldestTy })
    }
    for (let i = dynBudget; i < dynCount && out.length < limit; i++) {
      const a = i * 5
      out.push({ level: dynData[a], slotX: dynData[a + 1], slotY: dynData[a + 2], tx: dynData[a + 3], ty: dynData[a + 4] })
    }
    for (let i = 0; i < out.length; i++) {
      const t = out[i]
      const slot = t.slotX + tiles * t.slotY
      this.drawn[t.level][slot >> 5] |= 1 << (slot & 31)
      this.wrong[t.level][slot >> 5] &= ~(1 << (slot & 31))
      this.dynWrong[t.level][slot >> 5] &= ~(1 << (slot & 31))
      this.when[t.level][slot] = this.clock
      this.renderGen[t.level][slot] = ++this.renderClock
    }
    return out
  }

  /**
   * An edit changes what is on the sun's lines through it: every tile those lines cross is to be drawn again. It is
   * used as it is until then: a shadow a few frames late is not seen, and a street that burns is edited ten times a
   * second, which with its tiles thrown away had the shader tracing every shadow there (three times the march).
   */
  spoil(e: Pick<Edit, 'box'>) {
    if (this.following) this.ahead?.spoil(e)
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
   * Ages only drawn tiles in `level` whose sun-projection square intersects the 3D AABB `[x0..x1, y0..y1, z0..z1]`
   * (in finest cells) using an exact 2D zonotope Separating Axis Theorem test in `(u, v)` space (#1617).
   */
  private ageStripBox(level: number, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): number {
    const size = (1 << level) * SUN_TILE
    const halfTile = 0.5 * size
    const mx = (x0 + x1) * 0.5, my = (y0 + y1) * 0.5, mz = (z0 + z1) * 0.5
    const hx = (x1 - x0) * 0.5, hy = (y1 - y0) * 0.5, hz = (z1 - z0) * 0.5
    const ux = this.u[0], uy = this.u[1], uz = this.u[2]
    const vx = this.v[0], vy = this.v[1], vz = this.v[2]
    const cu = mx * ux + my * uy + mz * uz
    const cv = mx * vx + my * vy + mz * vz
    const exU = hx * ux, exV = hx * vx
    const eyU = hy * uy, eyV = hy * vy
    const ezU = hz * uz, ezV = hz * vz
    const ru = Math.abs(exU) + Math.abs(eyU) + Math.abs(ezU) + halfTile + 1e-4
    const rv = Math.abs(exV) + Math.abs(eyV) + Math.abs(ezV) + halfTile + 1e-4
    // Edge-normal separating axes of the projected AABB zonotope in 2D `(u, v)`.
    const nxU = -exV, nxV = exU
    const limX = Math.abs(nxU * eyU + nxV * eyV) + Math.abs(nxU * ezU + nxV * ezV) + halfTile * (Math.abs(nxU) + Math.abs(nxV)) + 1e-4
    const nyU = -eyV, nyV = eyU
    const limY = Math.abs(nyU * exU + nyV * exV) + Math.abs(nyU * ezU + nyV * ezV) + halfTile * (Math.abs(nyU) + Math.abs(nyV)) + 1e-4
    const nzU = -ezV, nzV = ezU
    const limZ = Math.abs(nzU * exU + nzV * exV) + Math.abs(nzU * eyU + nzV * eyV) + halfTile * (Math.abs(nzU) + Math.abs(nzV)) + 1e-4

    const held = this.held[level], drawnBits = this.drawn[level], when = this.when[level]
    const count = this.tiles * this.tiles
    let aged = 0
    for (let slot = 0; slot < count; slot++) {
      if (when[slot] === 0 || (drawnBits[slot >> 5] & (1 << (slot & 31))) === 0) continue
      const hOff = slot << 1
      const tx = held[hOff], ty = held[hOff + 1]
      if (tx === 0x7fffffff) continue
      const du = (tx + 0.5) * size - cu
      if (Math.abs(du) > ru) continue
      const dv = (ty + 0.5) * size - cv
      if (Math.abs(dv) > rv) continue
      if (Math.abs(nxU * du + nxV * dv) > limX) continue
      if (Math.abs(nyU * du + nyV * dv) > limY) continue
      if (Math.abs(nzU * du + nzV * dv) > limZ) continue
      when[slot] = 0
      aged++
    }
    return aged
  }

  /**
   * A box moved. A tile's line was followed from where it came into the box as the box then stood, so a
   * point the box has since come to hold, further from the sun than that, may be told it is lit when
   * something stands between. When `shift` is supplied for a smooth toroidal shift, only drawn tiles
   * whose sun lines intersect the newly wrapped strip(s) are aged; full cascade invalidation is reserved
   * for teleports, initial box placement, or callers without shift bounds (#1617).
   */
  age(level: number, shift?: SunBoxShift): number {
    if (this.following) this.ahead?.age(level, shift)
    if (level < 0 || level >= this.levels) return 0
    if (!shift) {
      this.when[level].fill(0)
      this.lastAged = this.tiles * this.tiles
      return this.lastAged
    }
    const { oldOrigin, newOrigin, grid } = shift
    const gx = grid[0], gy = grid[1], gz = grid[2]
    if (!Number.isFinite(oldOrigin[0]) || !Number.isFinite(oldOrigin[1]) || !Number.isFinite(oldOrigin[2])) {
      this.when[level].fill(0)
      this.lastAged = this.tiles * this.tiles
      return this.lastAged
    }
    const dx = newOrigin[0] - oldOrigin[0]
    const dy = newOrigin[1] - oldOrigin[1]
    const dz = newOrigin[2] - oldOrigin[2]
    if (dx === 0 && dy === 0 && dz === 0) {
      this.lastAged = 0
      return 0
    }
    if (Math.abs(dx) >= gx || Math.abs(dy) >= gy || Math.abs(dz) >= gz) {
      this.when[level].fill(0)
      this.lastAged = this.tiles * this.tiles
      return this.lastAged
    }
    const sectorCells = SUN_TILE << level
    const nx0 = newOrigin[0] * sectorCells, nx1 = (newOrigin[0] + gx) * sectorCells
    const ny0 = newOrigin[1] * sectorCells, ny1 = (newOrigin[1] + gy) * sectorCells
    const nz0 = newOrigin[2] * sectorCells, nz1 = (newOrigin[2] + gz) * sectorCells
    let aged = 0
    if (dx !== 0) {
      const sx0 = (dx > 0 ? oldOrigin[0] + gx : newOrigin[0]) * sectorCells
      const sx1 = (dx > 0 ? newOrigin[0] + gx : oldOrigin[0]) * sectorCells
      aged += this.ageStripBox(level, sx0, ny0, nz0, sx1, ny1, nz1)
    }
    if (dy !== 0) {
      const sy0 = (dy > 0 ? oldOrigin[1] + gy : newOrigin[1]) * sectorCells
      const sy1 = (dy > 0 ? newOrigin[1] + gy : oldOrigin[1]) * sectorCells
      aged += this.ageStripBox(level, nx0, sy0, nz0, nx1, sy1, nz1)
    }
    if (dz !== 0) {
      const sz0 = (dz > 0 ? oldOrigin[2] + gz : newOrigin[2]) * sectorCells
      const sz1 = (dz > 0 ? newOrigin[2] + gz : oldOrigin[2]) * sectorCells
      aged += this.ageStripBox(level, nx0, ny0, sz0, nx1, ny1, sz1)
    }
    this.lastAged = aged
    return aged
  }

  /** A deferred level cannot refresh edits or moving casters. Let the shader
   * fall through those tiles to the next map until fine updates resume. */
  discardSpoiledBelow(floor: number) {
    for (let level = 0; level < Math.min(floor, this.levels); level++) {
      const drawn = this.drawn[level], wrong = this.wrong[level], dynamic = this.dynWrong[level]
      for (let i = 0; i < drawn.length; i++) drawn[i] &= ~(wrong[i] | dynamic[i])
    }
  }

  /** Everything is to be drawn again: the world behind the maps changed wholesale. */
  spoilAll() {
    if (this.following) this.ahead?.spoilAll()
    for (const d of this.drawn) d.fill(0)
    for (const w of this.wrong) w.fill(0)
    for (const dw of this.dynWrong) dw.fill(0)
    for (const pd of this.prevDyn) pd.fill(0)
    for (const rg of this.renderGen) rg.fill(0)
    this.lastDynHash = 0
  }

  /**
   * Returns the monotonic static-render generation for `(level, slotX, slotY)` if it is currently drawn
   * and still holds world tile `(tx, ty)`, or `0` otherwise (#1776).
   */
  tileStaticGen(level: number, slotX: number, slotY: number, tx: number, ty: number): number {
    if (level < 0 || level >= this.levels) return 0
    const slot = slotX + this.tiles * slotY
    if (!this.isDrawn(level, slot)) return 0
    const hOff = slot << 1
    if (this.held[level][hOff] !== tx || this.held[level][hOff + 1] !== ty) return 0
    return this.renderGen[level][slot]
  }

  /**
   * Projects world-space Dynamic SBV AABBs (in 10 cm cells) into sun-map `(u, v)` tile masks and marks
   * both previous and current footprints dirty whenever casters move, spawn, or disappear (#1776).
   * Returns the number of newly dirtied drawn tiles across levels `0..min(1, levels-1)`.
   */
  spoilDynamic(boxes: readonly SunDynamicBox[]): number {
    const maxLevels = Math.min(2, this.levels)
    let h = boxes.length | 0
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i]
      for (let k = 0; k < 6; k++) {
        h = (Math.imul(h ^ Math.round(b[k] * 16), 0x45d9f3b)) | 0
      }
    }
    if (h === this.lastDynHash) return 0
    this.lastDynHash = h

    const ux = this.u[0], uy = this.u[1], uz = this.u[2]
    const vx = this.v[0], vy = this.v[1], vz = this.v[2]
    let marked = 0

    for (let level = 0; level < maxLevels; level++) {
      const cur = this.curDynScratch[level]
      cur.fill(0)
      const size = (1 << level) * SUN_TILE
      const held = this.held[level]
      const drawnBits = this.drawn[level]

      for (let i = 0; i < boxes.length; i++) {
        const b = boxes[i]
        const mx = (b[0] + b[3]) * 0.5, my = (b[1] + b[4]) * 0.5, mz = (b[2] + b[5]) * 0.5
        const hx = (b[3] - b[0]) * 0.5, hy = (b[4] - b[1]) * 0.5, hz = (b[5] - b[2]) * 0.5
        const cu = mx * ux + my * uy + mz * uz
        const cv = mx * vx + my * vy + mz * vz
        const ru = Math.abs(hx * ux) + Math.abs(hy * uy) + Math.abs(hz * uz) + 2
        const rv = Math.abs(hx * vx) + Math.abs(hy * vy) + Math.abs(hz * vz) + 2
        const tx0 = Math.floor((cu - ru) / size)
        const tx1 = Math.floor((cu + ru) / size)
        const ty0 = Math.floor((cv - rv) / size)
        const ty1 = Math.floor((cv + rv) / size)
        for (let ty = ty0; ty <= ty1; ty++) {
          const slotY = mod(ty, this.tiles)
          for (let tx = tx0; tx <= tx1; tx++) {
            const slotX = mod(tx, this.tiles)
            const slot = slotX + this.tiles * slotY
            if (held[slot * 2] === tx && held[slot * 2 + 1] === ty) {
              cur[slot >> 5] |= 1 << (slot & 31)
            }
          }
        }
      }

      const prev = this.prevDyn[level]
      const dw = this.dynWrong[level]
      for (let w = 0; w < 8; w++) {
        const union = (prev[w] | cur[w]) & drawnBits[w]
        if (union !== 0) {
          dw[w] |= union
          let bits = union
          while (bits !== 0) { bits &= bits - 1; marked++ }
        }
        prev[w] = cur[w]
      }
    }
    return marked
  }

  /**
   * Returns all currently drawn `SunTile`s (level 0 first, then level 1, up to `maxTiles`) whose sun-projection
   * footprint overlaps any box in `boxes` (#1776), used by `DynamicSbvRenderer.castSunShadows`.
   */
  dynamicTilesFor(boxes: readonly SunDynamicBox[], maxTiles = 16): SunTile[] {
    if (!boxes.length || maxTiles <= 0) return []
    const out: SunTile[] = []
    const maxLevels = Math.min(2, this.levels)
    const ux = this.u[0], uy = this.u[1], uz = this.u[2]
    const vx = this.v[0], vy = this.v[1], vz = this.v[2]
    for (let level = 0; level < maxLevels && out.length < maxTiles; level++) {
      const seen = this.curDynScratch[level]
      seen.fill(0)
      const size = (1 << level) * SUN_TILE
      const held = this.held[level]
      for (let i = 0; i < boxes.length && out.length < maxTiles; i++) {
        const b = boxes[i]
        const mx = (b[0] + b[3]) * 0.5, my = (b[1] + b[4]) * 0.5, mz = (b[2] + b[5]) * 0.5
        const hx = (b[3] - b[0]) * 0.5, hy = (b[4] - b[1]) * 0.5, hz = (b[5] - b[2]) * 0.5
        const cu = mx * ux + my * uy + mz * uz
        const cv = mx * vx + my * vy + mz * vz
        const ru = Math.abs(hx * ux) + Math.abs(hy * uy) + Math.abs(hz * uz) + 2
        const rv = Math.abs(hx * vx) + Math.abs(hy * vy) + Math.abs(hz * vz) + 2
        const tx0 = Math.floor((cu - ru) / size)
        const tx1 = Math.floor((cu + ru) / size)
        const ty0 = Math.floor((cv - rv) / size)
        const ty1 = Math.floor((cv + rv) / size)
        for (let ty = ty0; ty <= ty1 && out.length < maxTiles; ty++) {
          const slotY = mod(ty, this.tiles)
          for (let tx = tx0; tx <= tx1 && out.length < maxTiles; tx++) {
            const slotX = mod(tx, this.tiles)
            const slot = slotX + this.tiles * slotY
            const word = slot >> 5, bit = 1 << (slot & 31)
            if ((seen[word] & bit) !== 0) continue
            if (held[slot * 2] === tx && held[slot * 2 + 1] === ty && this.isDrawn(level, slot)) {
              seen[word] |= bit
              out.push({ level, slotX, slotY, tx, ty })
            }
          }
        }
      }
    }
    return out
  }

  /** Records tiles that received a Dynamic SBV shadow overlay so a portal `trade()` refreshes them cleanly (#1776). */
  recordDynamicShadowTiles(tiles: readonly SunTile[]): void {
    for (let i = 0; i < tiles.length; i++) {
      const t = tiles[i]
      if (t.level < 0 || t.level >= this.levels) continue
      const slot = t.slotX + this.tiles * t.slotY
      this.prevDyn[t.level][slot >> 5] |= 1 << (slot & 31)
    }
  }

  /** Clears a tile from `prevDyn` once its clean static depth has been restored (#1776). */
  clearDynamicShadowTile(level: number, slotX: number, slotY: number): void {
    if (level < 0 || level >= this.levels) return
    const slot = slotX + this.tiles * slotY
    this.prevDyn[level][slot >> 5] &= ~(1 << (slot & 31))
  }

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
    this.ahead?.destroy()
    try { this.texture.destroy() } catch { /* already destroyed or device lost */ }
  }
}
