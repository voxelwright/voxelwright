import { createComputePipeline } from './pipeline-registry.ts'
// On-demand QA for the active render rectangle, in linear scene color before tone mapping.
type VisibilityKind = 'visSurfTag' | 'packed'
type FloatSamples = Float32Array | readonly number[]
type UintSamples = Uint32Array | readonly number[]

export interface BufferFrame {
  readonly width: number
  readonly height: number
  /** Nine values per pixel in row-major order: linear RGB, surfaceAux RGBA, velocity XY. */
  readonly samples: FloatSamples
  /** One integer tag or four raw marcher words (cell XYZ and packed metadata) per pixel. */
  readonly vis0?: { readonly kind: VisibilityKind; readonly values: UintSamples }
}

export interface BufferCapture extends BufferFrame {
  /** The immediately preceding frame of the same run, when comparing temporal residuals across runs. */
  readonly previous?: BufferFrame
}

export interface BufferViews {
  readonly width: number
  readonly height: number
  readonly color: GPUTextureView
  readonly surfaceAux: GPUTextureView
  readonly velocityView: GPUTextureView
  /** Integer texture view: r32uint tags or rgba32uint marcher visibility. */
  readonly vis0?: { readonly kind: VisibilityKind; readonly view: GPUTextureView }
}

const SAMPLE_WORDS = 9
const ALBEDO = 3
const REACTIVE = 6
const VELOCITY = 7
const TILE_SIZE = 32

function visibilityWords(kind?: VisibilityKind): number {
  switch (kind) {
    case undefined: return 0
    case 'visSurfTag': return 1
    case 'packed': return 4
    default: throw new TypeError('Buffer QA requires visSurfTag or packed visibility')
  }
}

function pixelCount(width: number, height: number): number {
  const pixels = width * height
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 ||
      !Number.isSafeInteger(pixels * SAMPLE_WORDS)) {
    throw new RangeError('Buffer QA requires positive integer frame dimensions')
  }
  return pixels
}

/** Submit immediately after the frame's render commands. All views must cover its top-left active rectangle
 * and have TEXTURE_BINDING usage. The capture owns its CPU arrays. For JSON, convert them with Array.from. */
export async function captureBufferFrame(device: GPUDevice, input: BufferViews): Promise<BufferFrame> {
  const { width, height, color, surfaceAux, velocityView, vis0 } = input
  const pixels = pixelCount(width, height)
  const visWords = visibilityWords(vis0?.kind)
  const stride = SAMPLE_WORDS + visWords
  // The first word reports whether all source views cover the requested rectangle.
  const bytes = (1 + pixels * stride) * Uint32Array.BYTES_PER_ELEMENT
  if (bytes > Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize) ||
      Math.ceil(Math.max(width, height) / 8) > device.limits.maxComputeWorkgroupsPerDimension) {
    throw new RangeError('Buffer QA capture exceeds device limits')
  }

  let storage: GPUBuffer | undefined
  let readback: GPUBuffer | undefined
  try {
    device.pushErrorScope('validation')
    try {
      const module = device.createShaderModule({ label: 'buffer-qa-pack', code: /* wgsl */ `
        @group(0) @binding(0) var color: texture_2d<f32>;
        @group(0) @binding(1) var surfaceAux: texture_2d<f32>;
        @group(0) @binding(2) var velocity: texture_2d<f32>;
        @group(0) @binding(3) var<storage, read_write> words: array<u32>;
        ${vis0 ? '@group(0) @binding(4) var vis: texture_2d<u32>;' : ''}

        @compute @workgroup_size(8, 8)
        fn pack(@builtin(global_invocation_id) id: vec3u) {
          let size = vec2u(${width}u, ${height}u);
          if (any(id.xy >= size)) { return; }
          if (all(id.xy == vec2u(0u))) {
            words[0] = u32(all(textureDimensions(color) >= size)
                        && all(textureDimensions(surfaceAux) >= size)
                        && all(textureDimensions(velocity) >= size)
                        ${vis0 ? '&& all(textureDimensions(vis) >= size)' : ''});
          }
          let xy = vec2i(id.xy);
          let c = bitcast<vec4u>(textureLoad(color, xy, 0));
          let aux = bitcast<vec4u>(textureLoad(surfaceAux, xy, 0));
          let v = bitcast<vec4u>(textureLoad(velocity, xy, 0));
          let i = 1u + (id.y * size.x + id.x) * ${stride}u;
          words[i] = c.x;
          words[i + 1u] = c.y;
          words[i + 2u] = c.z;
          words[i + 3u] = aux.x;
          words[i + 4u] = aux.y;
          words[i + 5u] = aux.z;
          words[i + 6u] = aux.w;
          words[i + 7u] = v.x;
          words[i + 8u] = v.y;
          ${vis0 ? 'let hit = textureLoad(vis, xy, 0); words[i + 9u] = hit.x;' : ''}
          ${vis0?.kind === 'packed' ? 'words[i + 10u] = hit.y; words[i + 11u] = hit.z; words[i + 12u] = hit.w;' : ''}
        }
      ` })
      const pipeline = createComputePipeline(device, { label: 'buffer-qa-pack', layout: 'auto', compute: { module } }, { warmPhase: 'studio', allowSync: true })
      storage = device.createBuffer({ label: 'buffer-qa-packed', size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
      readback = device.createBuffer({ label: 'buffer-qa-readback', size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const entries: GPUBindGroupEntry[] = [
        { binding: 0, resource: color },
        { binding: 1, resource: surfaceAux },
        { binding: 2, resource: velocityView },
        { binding: 3, resource: { buffer: storage } },
      ]
      if (vis0) entries.push({ binding: 4, resource: vis0.view })
      const group = device.createBindGroup({ label: 'buffer-qa-inputs', layout: pipeline.getBindGroupLayout(0), entries })
      const encoder = device.createCommandEncoder({ label: 'buffer-qa-capture' })
      const pass = encoder.beginComputePass({ label: 'buffer-qa-pack' })
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, group)
      pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8))
      pass.end()
      encoder.copyBufferToBuffer(storage, 0, readback, 0, bytes)
      device.queue.submit([encoder.finish()])
    } catch (cause) {
      const error = await device.popErrorScope()
      if (error) throw new Error(`Buffer QA GPU validation failed: ${error.message}`, { cause })
      throw cause
    }

    const buffer = readback
    const [error, mapping] = await Promise.allSettled([
      device.popErrorScope(),
      Promise.resolve().then(() => buffer.mapAsync(GPUMapMode.READ)),
    ])
    if (error.status === 'rejected') throw error.reason
    if (error.value) throw new Error(`Buffer QA GPU validation failed: ${error.value.message}`)
    if (mapping.status === 'rejected') throw mapping.reason
    const mapped = buffer.getMappedRange()
    const words = new Uint32Array(mapped)
    if (words[0] !== 1) throw new RangeError('Buffer QA view is smaller than the active rectangle')
    const floats = new Float32Array(mapped)
    const samples = new Float32Array(pixels * SAMPLE_WORDS)
    const values = vis0 && new Uint32Array(pixels * visWords)
    for (let pixel = 0; pixel < pixels; pixel++) {
      const start = 1 + pixel * stride
      for (let i = 0; i < SAMPLE_WORDS; i++) samples[pixel * SAMPLE_WORDS + i] = floats[start + i]
      if (values) {
        for (let i = 0; i < visWords; i++) values[pixel * visWords + i] = words[start + SAMPLE_WORDS + i]
      }
    }
    return { width, height, samples, ...(vis0 && values ? { vis0: { kind: vis0.kind, values } } : {}) }
  } finally {
    readback?.destroy()
    storage?.destroy()
  }
}

export interface BufferMetric {
  /** RGB RMS error per pixel, or 1 for a visibility mismatch. p99 uses the nearest rank. */
  readonly rmse: number
  readonly p99: number
  readonly samples: number
  readonly hotRegions: readonly {
    x: number; y: number; width: number; height: number
    rmse: number; peak: number; samples: number; meanReactiveWeight: number
  }[]
}

export interface BufferDelta {
  readonly mode: 'comparison' | 'adjacent'
  readonly width: number
  readonly height: number
  readonly visibility: VisibilityKind | null
  /** Null means no comparable pixels or missing history. */
  readonly geometry: BufferMetric | null
  readonly lighting: BufferMetric | null
  readonly temporalFlicker: BufferMetric | null
}

class Metric {
  private readonly width: number
  private readonly height: number
  private readonly columns: number
  private readonly errors: Float64Array
  private readonly tiles: { squared: number; peak: number; count: number; reactive: number }[]
  private count = 0
  private squared = 0

  constructor(width: number, height: number) {
    this.width = width
    this.height = height
    this.columns = Math.ceil(width / TILE_SIZE)
    this.errors = new Float64Array(width * height)
    this.tiles = Array.from({ length: this.columns * Math.ceil(height / TILE_SIZE) },
      () => ({ squared: 0, peak: 0, count: 0, reactive: 0 }))
  }

  add(x: number, y: number, reactive: number, squared: number): void {
    const error = Math.sqrt(squared)
    const tile = this.tiles[Math.floor(y / TILE_SIZE) * this.columns + Math.floor(x / TILE_SIZE)]
    this.errors[this.count++] = error
    this.squared += squared
    tile.squared += squared
    tile.peak = Math.max(tile.peak, error)
    tile.count++
    tile.reactive += reactive
  }

  summary(): BufferMetric | null {
    if (!this.count) return null
    const sorted = this.errors.subarray(0, this.count).sort()
    const hotRegions = this.tiles.flatMap((tile, i) => {
      if (tile.peak === 0) return []
      const x = (i % this.columns) * TILE_SIZE
      const y = Math.floor(i / this.columns) * TILE_SIZE
      return [{
        x, y, width: Math.min(TILE_SIZE, this.width - x), height: Math.min(TILE_SIZE, this.height - y),
        rmse: Math.sqrt(tile.squared / tile.count), peak: tile.peak, samples: tile.count,
        meanReactiveWeight: tile.reactive / tile.count,
      }]
    }).sort((a, b) => b.rmse - a.rmse || b.peak - a.peak).slice(0, 8)
    return {
      rmse: Math.sqrt(this.squared / this.count),
      p99: sorted[Math.ceil(this.count * 0.99) - 1],
      samples: this.count,
      hotRegions,
    }
  }
}

function validateFrame(frame: BufferFrame, width: number, height: number): void {
  const pixels = pixelCount(frame.width, frame.height)
  if (frame.width !== width || frame.height !== height) throw new RangeError('Buffer QA frame dimensions differ')
  if (frame.samples.length !== pixels * SAMPLE_WORDS) {
    throw new TypeError('Buffer QA requires nine finite samples per pixel')
  }
  for (const sample of frame.samples) {
    if (!Number.isFinite(Math.fround(sample))) throw new TypeError('Buffer QA requires finite float32 samples')
  }
  const vis = frame.vis0
  if (vis) {
    if (vis.values.length !== pixels * visibilityWords(vis.kind)) {
      throw new TypeError('Buffer QA visibility data does not match its frame')
    }
    for (const value of vis.values) {
      if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
        throw new TypeError('Buffer QA requires unsigned 32-bit visibility words')
      }
    }
  }
}

function sameVisibility(a: BufferFrame, ai: number, b: BufferFrame, bi: number): boolean {
  if (!a.vis0 || !b.vis0 || a.vis0.kind !== b.vis0.kind) return true
  const stride = visibilityWords(a.vis0.kind)
  for (let word = 0; word < stride; word++) {
    if (a.vis0.values[ai * stride + word] !== b.vis0.values[bi * stride + word]) return false
  }
  return true
}

interface Footprint {
  readonly nearest: number
  readonly corners: readonly [number, number, number, number]
  readonly weights: readonly [number, number, number, number]
}

function footprint(frame: BufferFrame, x: number, y: number): Footprint | null {
  const { width, height, samples } = frame
  const i = (y * width + x) * SAMPLE_WORDS + VELOCITY
  // UV is in the active rectangle. Convert to pixel-center coordinates before bilinear sampling.
  const px = x + samples[i] * width
  const py = y + samples[i + 1] * height
  if (px < -0.5 || px >= width - 0.5 || py < -0.5 || py >= height - 0.5) return null

  const cx = Math.max(0, Math.min(px, width - 1))
  const cy = Math.max(0, Math.min(py, height - 1))
  const left = Math.floor(cx)
  const top = Math.floor(cy)
  const right = Math.min(left + 1, width - 1)
  const bottom = Math.min(top + 1, height - 1)
  const fx = cx - left
  const fy = cy - top
  return {
    nearest: Math.round(cy) * width + Math.round(cx),
    corners: [top * width + left, top * width + right, bottom * width + left, bottom * width + right],
    weights: [(1 - fx) * (1 - fy), fx * (1 - fy), (1 - fx) * fy, fx * fy],
  }
}

function stableFootprint(frame: BufferFrame, pixel: number, history: BufferFrame, area: Footprint): boolean {
  return area.corners.every((corner, i) => area.weights[i] === 0 || sameVisibility(frame, pixel, history, corner))
}

function albedo(frame: BufferFrame, index: number): number {
  return Math.max(frame.samples[index + ALBEDO], 0.25)
}

function irradiance(frame: BufferFrame, index: number): number {
  return frame.samples[index] / albedo(frame, index)
}

function reprojectedIrradiance(history: BufferFrame, area: Footprint, channel: number): number {
  let value = 0
  for (let tap = 0; tap < area.corners.length; tap++) {
    value += irradiance(history, area.corners[tap] * SAMPLE_WORDS + channel) * area.weights[tap]
  }
  return value
}

function temporalResidual(frame: BufferFrame, index: number, history: BufferFrame, area: Footprint, channel: number): number {
  let previous = 0
  for (let tap = 0; tap < area.corners.length; tap++) {
    previous += history.samples[area.corners[tap] * SAMPLE_WORDS + channel] * area.weights[tap]
  }
  return Math.abs(frame.samples[index + channel] - previous)
}

/** Compare synchronized views across runs, or reproject an adjacent pair in the same run.
 * Cross-run temporal change is the delta between each run's absolute motion-compensated RGB residual.
 * Adjacent temporal change is the candidate's residual against the baseline. */
export function measureBufferDelta(
  baseline: BufferCapture,
  candidate: BufferCapture,
  mode: BufferDelta['mode'] = 'comparison',
): BufferDelta {
  if (mode !== 'comparison' && mode !== 'adjacent') throw new TypeError('Unknown buffer QA comparison mode')
  const { width, height } = candidate
  const adjacent = mode === 'adjacent'
  const baselineHistory = adjacent ? undefined : baseline.previous
  const candidateHistory = adjacent ? baseline : candidate.previous
  for (const frame of new Set([baseline, candidate, baselineHistory, candidateHistory])) {
    if (frame) validateFrame(frame, width, height)
  }
  const visibility = baseline.vis0?.kind === candidate.vis0?.kind ? candidate.vis0?.kind ?? null : null
  const geometry = new Metric(width, height)
  const lighting = new Metric(width, height)
  const flicker = new Metric(width, height)

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const pixel = y * width + x
      const current = pixel * SAMPLE_WORDS
      const reactive = candidate.samples[current + REACTIVE]
      const area = candidateHistory && footprint(candidate, x, y)
      const stableHistory = candidateHistory && area && stableFootprint(candidate, pixel, candidateHistory, area)
      if (!adjacent || area) {
        const referencePixel = adjacent && area ? area.nearest : pixel
        const reference = referencePixel * SAMPLE_WORDS
        const sameSurface = sameVisibility(candidate, pixel, baseline, referencePixel)
        let surfaceSquared = 0
        let lightSquared = 0
        for (let c = 0; c < 3; c++) {
          surfaceSquared += (albedo(candidate, current + c) - albedo(baseline, reference + c)) ** 2
          const before = adjacent && area ? reprojectedIrradiance(baseline, area, c) : irradiance(baseline, reference + c)
          lightSquared += (irradiance(candidate, current + c) - before) ** 2
        }
        geometry.add(x, y, reactive, sameSurface ? surfaceSquared / 3 : 1)
        if (sameSurface && (!adjacent || stableHistory)) lighting.add(x, y, reactive, lightSquared / 3)
      }

      if (!candidateHistory || !area || !stableHistory) continue
      const former = baselineHistory && footprint(baseline, x, y)
      if (!adjacent && (!baselineHistory || !former || !stableFootprint(baseline, pixel, baselineHistory, former) ||
          !sameVisibility(candidate, pixel, baseline, pixel))) continue
      let temporalSquared = 0
      for (let c = 0; c < 3; c++) {
        const residual = temporalResidual(candidate, current, candidateHistory, area, c)
        const before = baselineHistory && former ? temporalResidual(baseline, current, baselineHistory, former, c) : 0
        temporalSquared += (residual - before) ** 2
      }
      flicker.add(x, y, reactive, temporalSquared / 3)
    }
  }

  return {
    mode, width, height, visibility,
    geometry: geometry.summary(), lighting: lighting.summary(), temporalFlicker: flicker.summary(),
  }
}
