// Zero-GC Vose alias table builder and 64-byte ClusterLight staging buffer for ReSTIR-DI (#165, #1883).

export type RestirVec3 = readonly [number, number, number]

/** Byte size of each 64-byte `ClusterLight` record (aligned with `lights-cluster.ts`). */
export const RESTIR_LIGHT_BYTES = 64
/** Byte size of each compact GPU `Reservoir` (`vec4<u32>`). */
export const RESTIR_RESERVOIR_BYTES = 16
/** Byte size of each O(1) Vose alias-table entry (`LightAlias`). */
export const RESTIR_ALIAS_BYTES = 16
/** Sentinel light index for an empty reservoir. */
export const RESTIR_INVALID_LIGHT = 0xffffffff

const LIGHT_FLOATS = 16
const POINT_COS_OUTER = -2.0
const POINT_COS_INNER = -1.0

/**
 * Zero-GC Vose Alias Table builder for power-weighted O(1) importance sampling of 64-byte
 * `ClusterLight` records. Returns the total radiant power weight sum.
 *
 * Caller provides pre-allocated scratch buffers (`scaled`, `small`, `large`) of length `>= lightCount`
 * and `outF32` / `outU32` views over a `>= lightCount * 16` byte `ArrayBuffer`.
 */
export function buildLightAliasTable(
  lightsF32: Float32Array,
  lightCount: number,
  outF32: Float32Array,
  outU32: Uint32Array,
  scaled: Float32Array,
  small: Int32Array,
  large: Int32Array,
): number {
  const n = Math.max(0, lightCount | 0)
  if (n === 0) return 0

  let totalPower = 0
  for (let i = 0; i < n; i++) {
    const o = i * LIGHT_FLOATS
    const range = Math.max(lightsF32[o + 3], 0)
    const r = Math.max(lightsF32[o + 4], 0)
    const g = Math.max(lightsF32[o + 5], 0)
    const b = Math.max(lightsF32[o + 6], 0)
    const cosOuter = lightsF32[o + 7]
    const luma = r * 0.2126 + g * 0.7152 + b * 0.0722
    const coneFactor = cosOuter > -1.5 ? Math.max(0.05, 0.5 * (1 - Math.min(1, cosOuter))) : 1.0
    const power = luma * range * range * coneFactor
    scaled[i] = power
    totalPower += power
  }

  if (!(totalPower > 0)) {
    const invN = 1 / n
    for (let i = 0; i < n; i++) {
      const o = i * 4
      outF32[o + 0] = 1.0
      outU32[o + 1] = i
      outF32[o + 2] = invN
      outU32[o + 3] = 0
    }
    return 0
  }

  const invTotal = 1 / totalPower
  let smallTop = 0
  let largeTop = 0
  for (let i = 0; i < n; i++) {
    const pdf = scaled[i] * invTotal
    outF32[i * 4 + 2] = pdf
    outU32[i * 4 + 3] = 0
    const pScaled = pdf * n
    scaled[i] = pScaled
    if (pScaled < 1.0) small[smallTop++] = i
    else large[largeTop++] = i
  }

  while (smallTop > 0 && largeTop > 0) {
    const s = small[--smallTop]
    const l = large[--largeTop]
    outF32[s * 4 + 0] = scaled[s]
    outU32[s * 4 + 1] = l
    const rem = scaled[l] + scaled[s] - 1.0
    scaled[l] = rem
    if (rem < 1.0) small[smallTop++] = l
    else large[largeTop++] = l
  }

  while (largeTop > 0) {
    const l = large[--largeTop]
    outF32[l * 4 + 0] = 1.0
    outU32[l * 4 + 1] = l
  }
  while (smallTop > 0) {
    const s = small[--smallTop]
    outF32[s * 4 + 0] = 1.0
    outU32[s * 4 + 1] = s
  }

  return totalPower
}

export interface RestirLightBuffer {
  readonly maxLights: number
  readonly count: number
  readonly lightsBuffer: GPUBuffer
  readonly aliasBuffer: GPUBuffer
  beginFrame(anchorX?: number, anchorY?: number, anchorZ?: number): void
  addPoint(
    px: number, py: number, pz: number,
    r: number, g: number, b: number,
    range: number,
    sourceRadius?: number,
    shadowId?: number,
    kind?: number,
    flags?: number,
  ): number
  addSpot(
    px: number, py: number, pz: number,
    dx: number, dy: number, dz: number,
    r: number, g: number, b: number,
    range: number,
    cosOuter: number,
    cosInner: number,
    sourceRadius?: number,
    shadowId?: number,
    kind?: number,
    flags?: number,
  ): number
  upload(queue?: GPUQueue): void
  destroy(): void
}

/**
 * Zero-GC staging helper producing a 64-byte `ClusterLight` storage buffer plus matching O(1)
 * power-weighted Vose alias table for direct ReSTIR-DI use without an external cluster pass.
 */
export function createRestirLightBuffer(device: GPUDevice, maxLights = 512): RestirLightBuffer {
  const cap = Math.max(1, Math.floor(maxLights))
  const lightsRaw = new ArrayBuffer(cap * RESTIR_LIGHT_BYTES)
  const lightsF32 = new Float32Array(lightsRaw)
  const aliasRaw = new ArrayBuffer(cap * RESTIR_ALIAS_BYTES)
  const aliasF32 = new Float32Array(aliasRaw)
  const aliasU32 = new Uint32Array(aliasRaw)
  const scratchScaled = new Float32Array(cap)
  const scratchSmall = new Int32Array(cap)
  const scratchLarge = new Int32Array(cap)

  const lightsBuffer = device.createBuffer({
    label: 'restir-lights',
    size: cap * RESTIR_LIGHT_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  const aliasBuffer = device.createBuffer({
    label: 'restir-light-alias',
    size: cap * RESTIR_ALIAS_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })

  let count = 0
  let anchorX = 0
  let anchorY = 0
  let anchorZ = 0
  let destroyed = false

  return {
    maxLights: cap,
    get count() { return count },
    lightsBuffer,
    aliasBuffer,
    beginFrame(ax = 0, ay = 0, az = 0) {
      count = 0
      anchorX = ax
      anchorY = ay
      anchorZ = az
    },
    addPoint(px, py, pz, r, g, b, range, sourceRadius = 0, shadowId = 0, kind = 2, flags = 0) {
      if (count >= cap || !(range > 0)) return -1
      const idx = count++
      const o = idx * LIGHT_FLOATS
      lightsF32[o + 0] = px - anchorX
      lightsF32[o + 1] = py - anchorY
      lightsF32[o + 2] = pz - anchorZ
      lightsF32[o + 3] = range
      lightsF32[o + 4] = r
      lightsF32[o + 5] = g
      lightsF32[o + 6] = b
      lightsF32[o + 7] = POINT_COS_OUTER
      lightsF32[o + 8] = 0
      lightsF32[o + 9] = -1
      lightsF32[o + 10] = 0
      lightsF32[o + 11] = POINT_COS_INNER
      lightsF32[o + 12] = sourceRadius
      lightsF32[o + 13] = shadowId
      lightsF32[o + 14] = kind
      lightsF32[o + 15] = flags
      return idx
    },
    addSpot(px, py, pz, dx, dy, dz, r, g, b, range, cosOuter, cosInner, sourceRadius = 0, shadowId = 0, kind = 2, flags = 0) {
      if (count >= cap || !(range > 0)) return -1
      const invL = 1 / (Math.hypot(dx, dy, dz) || 1)
      const cOut = Math.max(-1.0, Math.min(0.9999, cosOuter))
      const cIn = Math.max(cOut + 1e-4, Math.min(1.0, cosInner))
      const idx = count++
      const o = idx * LIGHT_FLOATS
      lightsF32[o + 0] = px - anchorX
      lightsF32[o + 1] = py - anchorY
      lightsF32[o + 2] = pz - anchorZ
      lightsF32[o + 3] = range
      lightsF32[o + 4] = r
      lightsF32[o + 5] = g
      lightsF32[o + 6] = b
      lightsF32[o + 7] = cOut
      lightsF32[o + 8] = dx * invL
      lightsF32[o + 9] = dy * invL
      lightsF32[o + 10] = dz * invL
      lightsF32[o + 11] = cIn
      lightsF32[o + 12] = sourceRadius
      lightsF32[o + 13] = shadowId
      lightsF32[o + 14] = kind
      lightsF32[o + 15] = flags
      return idx
    },
    upload(queue: GPUQueue = device.queue) {
      if (destroyed || count === 0) return
      buildLightAliasTable(lightsF32, count, aliasF32, aliasU32, scratchScaled, scratchSmall, scratchLarge)
      queue.writeBuffer(lightsBuffer, 0, lightsRaw, 0, count * RESTIR_LIGHT_BYTES)
      queue.writeBuffer(aliasBuffer, 0, aliasRaw, 0, count * RESTIR_ALIAS_BYTES)
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      lightsBuffer.destroy()
      aliasBuffer.destroy()
    },
  }
}
