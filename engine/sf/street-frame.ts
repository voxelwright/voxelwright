// Read the frame that was actually drawn. One copy per sampled scanline,
// including the subpixel camera offset, instead of re-marching thousands
// of unjittered rays in subsequent frames with different geometry resident.
import type { BrowserContext, Page } from 'playwright'
import { cappedTanHalf } from '../page/fov.ts'

declare global {
  /** The city's own device, and the subpixel offset of its last frame: kept by `watchStreetFrame`. */
  var streetDevice: GPUDevice | undefined
  var streetJitter: [x: number, y: number] | undefined
}

/** One pixel of a drawn frame: where on the screen, the material and way of the cell hit, how far off it is, where (x, z, then the height y), the cell's tag as the march wrote it, how the hit was refined, and the hit cell. */
export type FrameHit = [
  px: number, py: number, material: number, way: number, t: number, x: number, z: number, y: number,
  tag: number, meta: number, cellX: number, cellY: number, cellZ: number,
]
/** What a settled frame was drawn from and with. */
export type FrameInfo = Awaited<ReturnType<typeof settleStreet>>

/** A camera as a shot asks for it: metres, radians, and the vertical field of view in degrees. */
export interface RequestedStreetCamera {
  readonly x: number
  readonly y: number
  readonly z: number
  readonly yaw: number
  readonly pitch: number
  readonly fov: number
}
/** A camera as the page drew it: the eye in cells, and the tangent of half the vertical angle. Subpixel jitter is not in it. */
export interface ObservedStreetCamera {
  readonly eye: readonly [number, number, number]
  readonly forward: readonly [number, number, number]
  readonly tanHalf: number
  readonly width?: number
  readonly height?: number
}

const EYE_TOLERANCE = 0.05 // cells: 5 mm
const FORWARD_TOLERANCE = 1e-3
const FORWARD_MIN_DOT = 0.99999
const TAN_HALF_TOLERANCE = 1e-3

/** What the page's `view()` gives for a camera (places/sf/main/camera.ts), wide-window cap included. */
export function expectedStreetCamera(requested: RequestedStreetCamera, aspect = 16 / 9): { eye: [number, number, number]; forward: [number, number, number]; tanHalf: number } {
  const { x, y, z, yaw, pitch, fov } = requested
  const cp = Math.cos(pitch)
  return {
    eye: [x * 10, y * 10, z * 10],
    forward: [Math.sin(yaw) * cp, Math.sin(pitch), -Math.cos(yaw) * cp],
    tanHalf: cappedTanHalf(Math.tan((fov * Math.PI) / 360), aspect),
  }
}

/** Throws unless a frame was drawn from the camera asked for (#3024: a shot at 25 degrees passed for one at 70). */
export function verifyStreetCamera(requested: RequestedStreetCamera, actual: ObservedStreetCamera, label: string, aspect?: number): void {
  const { x, y, z, yaw, pitch, fov } = requested
  if (![x, y, z, yaw, pitch, fov].every(Number.isFinite)) throw Error(`${label}: non-finite requested camera ${JSON.stringify({ x, y, z, yaw, pitch, fov })}`)
  const { eye, forward, tanHalf } = actual
  if (eye.length !== 3 || forward.length !== 3 || ![...eye, ...forward, tanHalf].every(Number.isFinite)) {
    throw Error(`${label}: non-finite drawn camera eye [${eye.join(', ')}] forward [${forward.join(', ')}] tanHalf ${tanHalf}`)
  }
  const ratio = aspect ?? (actual.width && actual.height ? actual.width / actual.height : undefined)
  if (ratio === undefined || !Number.isFinite(ratio) || ratio <= 0) throw Error(`${label}: missing or invalid aspect ${ratio}`)

  const expected = expectedStreetCamera(requested, ratio)
  const furthest = (a: readonly number[], b: readonly number[]) => Math.max(...a.map((v, i) => Math.abs(v - b[i])))
  const dot = forward.reduce((sum, v, i) => sum + v * expected.forward[i], 0)
  const wrong: string[] = []
  if (furthest(eye, expected.eye) > EYE_TOLERANCE) wrong.push('eye')
  if (furthest(forward, expected.forward) > FORWARD_TOLERANCE || dot < FORWARD_MIN_DOT) wrong.push('forward')
  if (Math.abs(tanHalf - expected.tanHalf) > TAN_HALF_TOLERANCE) wrong.push('fov')
  if (!wrong.length) return
  const say = (c: Pick<ObservedStreetCamera, 'eye' | 'forward' | 'tanHalf'>) =>
    `${(360 * Math.atan(c.tanHalf) / Math.PI).toFixed(2)}° (tanHalf ${c.tanHalf.toFixed(6)}), eye [${c.eye.map(v => v.toFixed(3)).join(', ')}], forward [${c.forward.map(v => v.toFixed(5)).join(', ')}]`
  throw Error(`${label}: drawn from the wrong camera (${wrong.join(', ')})\n  requested ${say(expected)}\n  actual    ${say(actual)}`)
}

/** The built city's address for a run of shots, opened at the first camera. A `fov=` in `extraQuery` stands alone, as the page reads the first one. */
export function streetShotUrl(baseUrl: string, start: Pick<RequestedStreetCamera, 'x' | 'y' | 'z' | 'fov'>, extraQuery = ''): string {
  const extra = extraQuery.replace(/^[?&]+/, '')
  const fov = /(?:^|&)fov=/.test(extra) ? '' : `&fov=${start.fov}`
  return `${baseUrl}/sf/index.html?intro=0&arrival=0&first=0&fly=1&hour=12.5&street=0&people=0&sound=0&scale=1&at=${start.x},${start.y},${start.z}${fov}${extra && '&' + extra}`
}

/** Whether writes to the page's `engine` reach the camera, the sky and the flags. Before they are accessors a write only makes a dead property (#3024). */
export function hasStreetCameraControls(engineObj: object | null | undefined): boolean {
  return ['fov', 'hour', 'flags'].every((key) => {
    for (let o: object | null = engineObj ?? null; o; o = Object.getPrototypeOf(o)) {
      const own = Object.getOwnPropertyDescriptor(o, key)
      if (own) return typeof own.set === 'function'
    }
    return false
  })
}

export async function watchStreetFrame(context: BrowserContext) {
  await context.addInitScript(() => {
    const texture = GPUDevice.prototype.createTexture
    GPUDevice.prototype.createTexture = function (descriptor) {
      if (descriptor.label === 'march-vis0') globalThis.streetDevice = this
      return texture.call(this, descriptor)
    }
    const write = GPUQueue.prototype.writeBuffer
    GPUQueue.prototype.writeBuffer = function (...args: Parameters<typeof write>) {
      const [buffer, offset, data] = args
      if (buffer.label === 'march-trace-params' && offset === 0 && data.byteLength >= 64) {
        const params = new Float32Array((data as Partial<ArrayBufferView>).buffer ?? data as ArrayBuffer, (data as Partial<ArrayBufferView>).byteOffset ?? 0, 16) // a bare buffer has neither field
        globalThis.streetJitter = [params[12], params[13]]
      }
      return write.apply(this, args)
    }
  })
}

// The first seven values retain the street_checks.py grid format. The
// remaining values distinguish a top from a reveal, wall, hole or glass.
export function streetFrame(page: Page, width: number, height: number, { first = 8, dx = 16, dy = 16 }: { first?: number; dx?: number; dy?: number } = {}) {
  return page.evaluate(async ({ width, height, first, dx, dy }) => {
    const device = globalThis.streetDevice
    const e = globalThis.engine
    const { eye, forward, right, up, tanHalf } = e.view()
    const jitter = globalThis.streetJitter
    const textures = [e.march!.vis0Texture!, e.march!.vis1Texture!] // the page has drawn: `settleStreet` waited for it
    if (!device || !jitter || e.scale !== 1 || textures.some(t => t.width < width || t.height < height)) throw Error('Missing full-resolution visibility')
    const rows = Math.ceil((height - first) / dy)
    const stride = Math.ceil(width / 16) * 256
    const buffer = device.createBuffer({ size: 2 * rows * stride, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    try {
      device.pushErrorScope('validation')
      const encoder = device.createCommandEncoder()
      for (let row = 0; row < rows; row++) {
        for (const [k, texture] of textures.entries()) {
          encoder.copyTextureToBuffer({ texture, origin: [0, first + row * dy, 0] },
            { buffer, offset: (row * 2 + k) * stride, bytesPerRow: stride }, [width, 1, 1])
        }
      }
      device.queue.submit([encoder.finish()])
      const error = await device.popErrorScope()
      if (error) throw Error(error.message)
      await buffer.mapAsync(GPUMapMode.READ)
      const data = buffer.getMappedRange(), cells = new Int32Array(data), hits = new Float32Array(data)
      const grid: FrameHit[] = []
      for (let row = 0; row < rows; row++) {
        const py = first + row * dy
        for (let px = Math.floor(dx / 2); px < width; px += dx) {
          const k = row * 2 * stride / 4 + px * 4
          const tag = cells[k + 3], t = hits[k + stride / 4]
          if (!(tag & 0x800000) || t <= 0) continue
          const u = (2 * (px + 0.5 + jitter[0]) - width) * tanHalf / height
          const v = (height - 2 * (py + 0.5 + jitter[1])) * tanHalf / height
          const ray = forward.map((f, i) => f + right[i] * u + up[i] * v)
          const len = Math.hypot(...ray)
          const [x, y, z] = eye.map((p, i) => p + t * ray[i] / len)
          grid.push([px, py, tag & 15, (tag >> 8) & 255, t, x, z, y, tag, hits[k + stride / 4 + 2], cells[k], cells[k + 1], cells[k + 2]])
        }
      }
      if (!grid.length) throw Error('Empty visibility frame')
      return { grid, eye, forward, right, up, tanHalf, jitter }
    } finally {
      buffer.destroy()
    }
  }, { width, height, first, dx, dy })
}

export async function settleStreet(page: Page, frames = 38) {
  await page.waitForTimeout(450)
  await page.waitForFunction(() => {
    // (Each caller waits for the page's first picture, which has a world and a march. Below too.)
    const e = globalThis.engine, s = e.world!.stats
    return !e.settling && e.seen.whole && s.ready && !s.wanted && !s.stale && e.far?.whole &&
      !e.march!.sun.undrawn && !e.march!.sun.spoiled && e.march!.glassReady !== false && e.march!.shadeDrawn.wanted
  }, null, { timeout: 180_000, polling: 150 })
  return page.evaluate(async (frames: number) => {
    const e = globalThis.engine
    e.taa?.reset?.()
    e.gi?.reset?.()
    e.restir?.reset?.()
    for (let i = 0; i < frames; i++) await new Promise(resolve => requestAnimationFrame(resolve))
    const s = e.world!.stats, c = document.querySelector<HTMLCanvasElement>('body>canvas')!
    const { eye, forward, tanHalf } = e.view()
    const info = {
      eye, forward, tanHalf, fov: e.fov, hour: e.hour, rain: e.rain, scale: e.scale, width: c.width, height: c.height,
      frames: e.frames, ready: s.ready, wanted: s.wanted, stale: s.stale, settling: e.settling,
      undrawn: e.march!.sun.undrawn, spoiled: e.march!.sun.spoiled, variant: e.march!.shadeDrawn,
      release: (await e.tiles.where()).release, tilesFailed: e.tiles.tally.failed, farFailed: e.far.stats.failed,
    }
    if (!info.release || info.tilesFailed || info.farFailed || !info.variant.wanted || info.wanted || info.stale ||
        info.scale !== 1 || info.undrawn || info.spoiled || info.settling || s.full || s.crashed) throw Error('Incomplete frame ' + JSON.stringify(info))
    return info
  }, frames)
}
