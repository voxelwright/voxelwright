// One retained surface per renderer. The adapter mutates its primitive
// objects in place, so remember the exact packed words the GPU received.
import { HW_FLAG, HW_KIND, MAX_PRIMS, PRIM_LAYOUT, PRIM_WORDS } from './primitives.ts'
import { GUIDE_PADDING } from './wgsl.ts'

const meta = PRIM_LAYOUT.meta.offset / 4
const state = PRIM_LAYOUT.state.offset / 4
const shape = PRIM_LAYOUT.shape.offset / 4

export class RetainedHardware {
  readonly color: GPUTexture
  readonly optics: GPUTexture
  readonly colorView: GPUTextureView
  readonly opticsView: GPUTextureView
  private readonly saved = new Uint32Array(MAX_PRIMS * PRIM_WORDS)
  private readonly old = new Float32Array(this.saved.buffer)
  private count = -1
  x = 0
  y = 0
  width = 0
  height = 0
  full = false

  constructor(device: GPUDevice, size: readonly [number, number]) {
    const layer = (label: string) => device.createTexture({
      label, size: [size[0], size[1]], format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
    })
    this.color = layer('hw-ui-surface')
    this.optics = layer('hw-ui-optics')
    this.colorView = this.color.createView()
    this.opticsView = this.optics.createView()
  }

  invalidate() { this.count = -1 }

  // A sliding control must erase both positions. Include shadows and
  // the full support of guided light, even when the lamp just went off.
  private include(words: Uint32Array, floats: Float32Array, i: number) {
    const scale = Math.max(0.5, floats[i + state + 2])
    const depth = floats[i + shape + 2]
    const guide = words[i + meta] === HW_KIND.keycap &&
      (words[i + meta + 1] & (HW_FLAG.primary | HW_FLAG.emitter))
    const fader = words[i + meta] === HW_KIND.fader ? Math.min(floats[i + 2], floats[i + 3]) / 4 : 0
    const pad = Math.ceil(2 * depth + Math.max(fader, (guide ? GUIDE_PADDING : 10) * scale) + 3)
    const x = floats[i], y = floats[i + 1]
    this.x = Math.min(this.x, Math.floor(x) - pad)
    this.y = Math.min(this.y, Math.floor(y) - pad)
    this.width = Math.max(this.width, Math.ceil(x + floats[i + 2]) + pad)
    this.height = Math.max(this.height, Math.ceil(y + floats[i + 3]) + pad)
  }

  update(words: Uint32Array, floats: Float32Array, count: number): boolean {
    const w = this.color.width, h = this.color.height
    this.full = this.count !== count
    this.x = w
    this.y = h
    this.width = this.height = 0
    let changed = this.full
    for (let i = 0; !this.full && i < count * PRIM_WORDS; i += PRIM_WORDS) {
      for (let j = i; j < i + PRIM_WORDS; j++) {
        if (this.saved[j] === words[j]) continue
        changed = true
        // Moving the case also moves the sky reflection across the bank.
        if (words[i + meta] === HW_KIND.panel || this.saved[i + meta] === HW_KIND.panel) this.full = true
        this.include(this.saved, this.old, i)
        this.include(words, floats, i)
        break
      }
    }
    if (this.full) {
      this.x = this.y = 0
      this.width = w
      this.height = h
    } else {
      if (!changed) return false
      this.x = Math.max(0, this.x)
      this.y = Math.max(0, this.y)
      this.width = Math.min(w, this.width) - this.x
      this.height = Math.min(h, this.height) - this.y
    }
    // Record off-screen changes too. A later move into view uploads the full list.
    this.saved.set(words.subarray(0, count * PRIM_WORDS))
    this.count = count
    return this.width > 0 && this.height > 0
  }

  destroy() { this.color.destroy(); this.optics.destroy() }
}
