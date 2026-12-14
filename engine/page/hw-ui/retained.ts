// One retained surface per renderer. The adapter mutates its primitive
// objects in place, so remember the exact packed words the GPU received.
import { HW_FLAG, HW_KIND, MAX_PRIMS, PRIM_LAYOUT, PRIM_WORDS } from './primitives.ts'
import { COVER_TILE, GUIDE_PAD_LONG, GUIDE_PAD_SHORT, INSERT_PAD } from './wgsl.ts'

const meta = PRIM_LAYOUT.meta.offset / 4
const state = PRIM_LAYOUT.state.offset / 4
const shape = PRIM_LAYOUT.shape.offset / 4
const clip = PRIM_LAYOUT.clip.offset / 4
/** Words compared per primitive (all 23 content words, excluding sequential `order` at index 23). */
const CMP_WORDS = PRIM_WORDS - 1

function isLightSource(words: Uint32Array, floats: Float32Array, i: number): boolean {
  if (words[i + meta] !== HW_KIND.keycap) return false
  const flags = words[i + meta + 1]
  return Boolean((flags & HW_FLAG.primary) || ((flags & HW_FLAG.emitter) && floats[i + state + 1] > 0))
}

function samePrim(a: Uint32Array, ai: number, b: Uint32Array, bi: number): boolean {
  for (let k = 0; k < CMP_WORDS; k++) {
    if (a[ai + k] !== b[bi + k]) return false
  }
  return true
}

// Exact quad margin matching wgsl.ts quadMargin() + 1 px AA guard.
function quadPad(words: Uint32Array, floats: Float32Array, i: number): number {
  const kind = words[i + meta]
  const scale = Math.max(0.5, floats[i + state + 2])
  const depth = floats[i + shape + 2]
  switch (kind) {
    case HW_KIND.panel: case HW_KIND.paintChip: case HW_KIND.knob: case HW_KIND.touchGlass:
      return Math.ceil(depth * 2 + 2 * scale) + 1
    case HW_KIND.keycap: return Math.ceil(4 * scale) + 1
    case HW_KIND.grooveLed: case HW_KIND.pinholeLed: return Math.ceil(9 * scale) + 1
    case HW_KIND.metalToggle: return Math.ceil(8 * scale) + 1
    case HW_KIND.fader:
      return Math.ceil(Math.max(Math.min(floats[i + 2], floats[i + 3]) * 0.25, 10 * scale) + depth * 1.5) + 1
    default: return 2
  }
}

// Bound the raster quad, including shadow and overhanging carriage.
function ownPad(words: Uint32Array, floats: Float32Array, i: number): number {
  const scale = Math.max(0.5, floats[i + state + 2])
  const depth = floats[i + shape + 2]
  const fader = words[i + meta] === HW_KIND.fader ? Math.min(floats[i + 2], floats[i + 3]) / 4 : 0
  return Math.ceil(2 * depth + Math.max(fader, 10 * scale) + 3)
}

export class RetainedHardware {
  readonly color: GPUTexture
  readonly optics: GPUTexture
  readonly depth: GPUTexture
  readonly colorView: GPUTextureView
  readonly opticsView: GPUTextureView
  readonly depthView: GPUTextureView
  readonly cover = new Float32Array(8)
  /** Tight pixel-space cover bounds (up to 2 AABBs) for scissored `fsCover` without 32-px tile bloat. */
  readonly coverPx = new Float32Array(8)
  /** Pairwise-disjoint pixel scissor rects `[x, y, w, h]` for partial rebakes. */
  readonly damageRects: [number, number, number, number][] = []
  private readonly saved = new Uint32Array(MAX_PRIMS * PRIM_WORDS)
  private readonly old = new Float32Array(this.saved.buffer)
  private count = -1
  x = 0
  y = 0
  width = 0
  height = 0
  full = false
  guidesDirty = true

  private lx0 = 0
  private ly0 = 0
  private lx1 = 0
  private ly1 = 0
  private rx0 = 0
  private ry0 = 0
  private rx1 = 0
  private ry1 = 0

  constructor(device: GPUDevice, size: readonly [number, number]) {
    const layer = (label: string) => device.createTexture({
      label, size: [size[0], size[1]], format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
    })
    this.color = layer('hw-ui-surface')
    this.optics = layer('hw-ui-optics')
    this.depth = device.createTexture({
      label: 'hw-ui-depth', size: [size[0], size[1]], format: 'depth16unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    })
    this.colorView = this.color.createView()
    this.opticsView = this.optics.createView()
    this.depthView = this.depth.createView()
  }

  invalidate() { this.count = -1; this.guidesDirty = true }

  // The map and status plates occupy opposite corners. One union would
  // shade the whole street between them. Group by centre, keeping each
  // part whole even when it crosses the midline. Bounds are in tiles.
  private measureCover(words: Uint32Array, floats: Float32Array, count: number) {
    const b = this.cover
    const p = this.coverPx
    b.fill(0)
    p.fill(0)
    b[0] = b[4] = p[0] = p[4] = this.color.width
    b[1] = b[5] = p[1] = p[5] = this.color.height
    for (let i = 0; i < count * PRIM_WORDS; i += PRIM_WORDS) {
      const pad = ownPad(words, floats, i)
      const qpad = quadPad(words, floats, i)
      const x = floats[i], y = floats[i + 1], w = floats[i + 2], h = floats[i + 3]
      const clipL = Math.floor(floats[i + clip])
      const clipT = Math.floor(floats[i + clip + 1])
      const clipR = Math.ceil(floats[i + clip + 2])
      const clipB = Math.ceil(floats[i + clip + 3])
      const left = Math.max(0, x - pad, clipL)
      const top = Math.max(0, y - pad, clipT)
      const right = Math.min(this.color.width, x + w + pad, clipR)
      const bottom = Math.min(this.color.height, y + h + pad, clipB)
      if (left >= right || top >= bottom) continue
      const k = 2 * x + w < this.color.width ? 0 : 4
      b[k] = Math.min(b[k], Math.floor(left / COVER_TILE))
      b[k + 1] = Math.min(b[k + 1], Math.floor(top / COVER_TILE))
      b[k + 2] = Math.max(b[k + 2], Math.ceil(right / COVER_TILE))
      b[k + 3] = Math.max(b[k + 3], Math.ceil(bottom / COVER_TILE))
      const qL = Math.max(0, Math.floor(x - qpad), clipL)
      const qT = Math.max(0, Math.floor(y - qpad), clipT)
      const qR = Math.min(this.color.width, Math.ceil(x + w + qpad), clipR)
      const qB = Math.min(this.color.height, Math.ceil(y + h + qpad), clipB)
      if (qL < qR && qT < qB) {
        p[k] = Math.min(p[k], qL)
        p[k + 1] = Math.min(p[k + 1], qT)
        p[k + 2] = Math.max(p[k + 2], qR)
        p[k + 3] = Math.max(p[k + 3], qB)
      }
    }
  }

  // A sliding control must erase both positions. Include shadows and
  // the full support of guided light, even when the lamp just went off.
  // Split left/right damage halves so a tab switch updates the rail and content
  // pane without re-baking unchanged chrome between them.
  private include(words: Uint32Array, floats: Float32Array, i: number) {
    const light = isLightSource(words, floats, i)
    if (light) this.guidesDirty = true
    const pad = ownPad(words, floats, i)
    const x = floats[i], y = floats[i + 1], bw = floats[i + 2], bh = floats[i + 3]
    let x0 = Math.floor(x) - pad
    let y0 = Math.floor(y) - pad
    let x1 = Math.ceil(x + bw) + pad
    let y1 = Math.ceil(y + bh) + pad
    if (light) {
      const scale = Math.max(0.5, floats[i + state + 2])
      const flags = words[i + meta + 1]
      if (flags & HW_FLAG.primary) {
        const ip = Math.ceil(INSERT_PAD * scale) + 3
        x0 = Math.min(x0, Math.floor(x) - ip)
        y0 = Math.min(y0, Math.floor(y) - ip)
        x1 = Math.max(x1, Math.ceil(x + bw) + ip)
        y1 = Math.max(y1, Math.ceil(y + bh) + ip)
      } else {
        // Bound the exact lamp-centred light guide support rather than padding the whole keycap.
        const upright = (flags & HW_FLAG.upright) !== 0
        const cx = x + bw * floats[i + state]
        const cy = y + bh * floats[i + state + 3]
        const rx = Math.ceil((upright ? GUIDE_PAD_SHORT : GUIDE_PAD_LONG) * scale) + 3
        const ry = Math.ceil((upright ? GUIDE_PAD_LONG : GUIDE_PAD_SHORT) * scale) + 3
        x0 = Math.min(x0, Math.floor(cx) - rx)
        y0 = Math.min(y0, Math.floor(cy) - ry)
        x1 = Math.max(x1, Math.ceil(cx) + rx)
        y1 = Math.max(y1, Math.ceil(cy) + ry)
      }
    }
    x0 = Math.max(0, x0)
    y0 = Math.max(0, y0)
    x1 = Math.min(this.color.width, x1)
    y1 = Math.min(this.color.height, y1)
    if (x0 >= x1 || y0 >= y1) return
    this.x = Math.min(this.x, x0)
    this.y = Math.min(this.y, y0)
    this.width = Math.max(this.width, x1)
    this.height = Math.max(this.height, y1)
    if (2 * x + bw < this.color.width) {
      this.lx0 = Math.min(this.lx0, x0)
      this.ly0 = Math.min(this.ly0, y0)
      this.lx1 = Math.max(this.lx1, x1)
      this.ly1 = Math.max(this.ly1, y1)
    } else {
      this.rx0 = Math.min(this.rx0, x0)
      this.ry0 = Math.min(this.ry0, y0)
      this.rx1 = Math.max(this.rx1, x1)
      this.ry1 = Math.max(this.ry1, y1)
    }
  }

  private panelsIdentical(words: Uint32Array, count: number): boolean {
    let oi = 0
    let ni = 0
    const oldEnd = this.count * PRIM_WORDS
    const newEnd = count * PRIM_WORDS
    while (true) {
      while (oi < oldEnd && this.saved[oi + meta] !== HW_KIND.panel) oi += PRIM_WORDS
      while (ni < newEnd && words[ni + meta] !== HW_KIND.panel) ni += PRIM_WORDS
      if (oi >= oldEnd && ni >= newEnd) return true
      if (oi >= oldEnd || ni >= newEnd) return false
      if (!samePrim(this.saved, oi, words, ni)) return false
      oi += PRIM_WORDS
      ni += PRIM_WORDS
    }
  }

  update(words: Uint32Array, floats: Float32Array, count: number): boolean {
    const w = this.color.width, h = this.color.height
    this.x = this.lx0 = this.rx0 = w
    this.y = this.ly0 = this.ry0 = h
    this.width = this.height = this.lx1 = this.ly1 = this.rx1 = this.ry1 = 0
    this.damageRects.length = 0
    this.full = false
    this.guidesDirty = false

    // Fast path: steady idle frame with identical primitives -> zero rebakes.
    if (this.count === count) {
      let changed = false
      for (let i = 0; i < count * PRIM_WORDS; i += PRIM_WORDS) {
        if (samePrim(this.saved, i, words, i)) continue
        changed = true
        if (words[i + meta] === HW_KIND.panel || this.saved[i + meta] === HW_KIND.panel) {
          this.full = true
          break
        }
        this.include(this.saved, this.old, i)
        this.include(words, floats, i)
      }
      if (!changed) return false
    } else if (this.count < 0 || !this.panelsIdentical(words, count)) {
      this.full = true
    } else {
      // Count changed (e.g. Settings tab switch) while every outer panel is unchanged:
      // diff order-preservingly so unchanged panels, headers, tabs, and footers stay retained.
      this.full = false
      const oldCount = this.count
      const minCount = Math.min(oldCount, count)
      let pre = 0
      while (pre < minCount && samePrim(this.saved, pre * PRIM_WORDS, words, pre * PRIM_WORDS)) pre++
      let suf = 0
      while (
        pre + suf < minCount &&
        samePrim(this.saved, (oldCount - 1 - suf) * PRIM_WORDS, words, (count - 1 - suf) * PRIM_WORDS)
      ) suf++
      const oldEnd = oldCount - suf
      const newEnd = count - suf
      let curNew = pre
      for (let oi = pre; oi < oldEnd; oi++) {
        const oOff = oi * PRIM_WORDS
        let match = -1
        for (let ni = curNew; ni < newEnd; ni++) {
          if (samePrim(this.saved, oOff, words, ni * PRIM_WORDS)) {
            match = ni
            break
          }
        }
        if (match >= 0) {
          for (let ni = curNew; ni < match; ni++) this.include(words, floats, ni * PRIM_WORDS)
          curNew = match + 1
        } else {
          this.include(this.saved, this.old, oOff)
        }
      }
      for (let ni = curNew; ni < newEnd; ni++) this.include(words, floats, ni * PRIM_WORDS)
    }

    if (this.full) {
      this.x = this.y = 0
      this.width = w
      this.height = h
      this.guidesDirty = true
    } else {
      if (this.width <= this.x || this.height <= this.y) {
        this.saved.set(words.subarray(0, count * PRIM_WORDS))
        this.count = count
        this.measureCover(words, floats, count)
        return false
      }
      this.width -= this.x
      this.height -= this.y
      const hasL = this.lx1 > this.lx0 && this.ly1 > this.ly0
      const hasR = this.rx1 > this.rx0 && this.ry1 > this.ry0
      const disjoint = hasL && hasR && (this.lx1 <= this.rx0 || this.rx1 <= this.lx0 || this.ly1 <= this.ry0 || this.ry1 <= this.ly0)
      const splitArea = (hasL ? (this.lx1 - this.lx0) * (this.ly1 - this.ly0) : 0) + (hasR ? (this.rx1 - this.rx0) * (this.ry1 - this.ry0) : 0)
      const unionArea = this.width * this.height
      // Only split into two scissor passes when the two halves are strictly disjoint and save >= 25% area;
      // overlapping/adjacent boxes would otherwise replay drawParts 2-4x for almost identical pixels.
      if (disjoint && unionArea > splitArea * 1.25) {
        this.damageRects.push([this.lx0, this.ly0, this.lx1 - this.lx0, this.ly1 - this.ly0])
        this.damageRects.push([this.rx0, this.ry0, this.rx1 - this.rx0, this.ry1 - this.ry0])
      } else {
        this.damageRects.push([this.x, this.y, this.width, this.height])
      }
    }
    // Record off-screen changes too. A later move into view uploads the full list.
    this.saved.set(words.subarray(0, count * PRIM_WORDS))
    this.count = count
    this.measureCover(words, floats, count)
    return this.width > 0 && this.height > 0
  }

  destroy() { this.color.destroy(); this.optics.destroy(); this.depth.destroy() }
}
