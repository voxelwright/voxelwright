// Live hot-swappable Asset Workbench shader uniform override block (#584):
// Neutral by default (1.0 scales, 0.0 biases, -1.0 sentinels for direct overrides) with an explicit
// `active` flag so untouched rendering is bit-identical to default with zero reload and zero recompile.
// Uses strictly erasable TypeScript syntax (Node stripTypeScriptTypes).

export interface WorkbenchKnobs {
  // Lighting (12)
  exposure: number
  sunIntensity: number
  ambientScale: number
  tubeIntensity: number
  pointIntensity: number
  contactShadowStrength: number
  floorGloss: number
  floorRoughMin: number
  floorRoughMax: number
  voidFadeStart: number
  voidFadeEnd: number
  neonWallGain: number
  // Paint / Body (8)
  paintRoughScale: number
  paintRoughBias: number
  clearcoatStrength: number
  clearcoatRough: number
  metallicScale: number
  fresnelGain: number
  shutlineDarken: number
  aoStrength: number
  // Glass / Lamps (7)
  glassTintScale: number
  glassOpacity: number
  glassReflectGain: number
  glassTransmission: number
  lampGlowGain: number
  drlGain: number
  lensFresnelGain: number
  // Reflections / FX (6)
  envReflectGain: number
  podiumReflGain: number
  podiumReflBlur: number
  smokeGain: number
  flameGain: number
  scorchGain: number
}

export type WorkbenchKnobKey = keyof WorkbenchKnobs
export type WorkbenchKnobsPatch = Partial<WorkbenchKnobs>

export interface WorkbenchKnobSpec {
  readonly key: WorkbenchKnobKey
  readonly category: 'lighting' | 'paint' | 'glass' | 'fx'
  readonly defaultValue: number
  readonly min: number
  readonly max: number
  /** When true, negative values (< 0) act as a neutral sentinel ("use default formula"). */
  readonly sentinelNegative?: boolean
}

export const WORKBENCH_KNOB_SPECS: readonly WorkbenchKnobSpec[] = [
  // Lighting
  { key: 'exposure', category: 'lighting', defaultValue: 1.0, min: 0.1, max: 4.0 },
  { key: 'sunIntensity', category: 'lighting', defaultValue: 1.0, min: 0.0, max: 4.0 },
  { key: 'ambientScale', category: 'lighting', defaultValue: 1.0, min: 0.0, max: 4.0 },
  { key: 'tubeIntensity', category: 'lighting', defaultValue: 1.0, min: 0.0, max: 4.0 },
  { key: 'pointIntensity', category: 'lighting', defaultValue: 1.0, min: 0.0, max: 4.0 },
  { key: 'contactShadowStrength', category: 'lighting', defaultValue: 1.0, min: 0.0, max: 3.0 },
  { key: 'floorGloss', category: 'lighting', defaultValue: -1.0, min: -1.0, max: 1.0, sentinelNegative: true },
  { key: 'floorRoughMin', category: 'lighting', defaultValue: -1.0, min: -1.0, max: 1.0, sentinelNegative: true },
  { key: 'floorRoughMax', category: 'lighting', defaultValue: -1.0, min: -1.0, max: 1.0, sentinelNegative: true },
  { key: 'voidFadeStart', category: 'lighting', defaultValue: -1.0, min: -1.0, max: 2.0, sentinelNegative: true },
  { key: 'voidFadeEnd', category: 'lighting', defaultValue: -1.0, min: -1.0, max: 3.0, sentinelNegative: true },
  { key: 'neonWallGain', category: 'lighting', defaultValue: 1.0, min: 0.0, max: 4.0 },
  // Paint / Body
  { key: 'paintRoughScale', category: 'paint', defaultValue: 1.0, min: 0.0, max: 4.0 },
  { key: 'paintRoughBias', category: 'paint', defaultValue: 0.0, min: -1.0, max: 1.0 },
  { key: 'clearcoatStrength', category: 'paint', defaultValue: 1.0, min: 0.0, max: 3.0 },
  { key: 'clearcoatRough', category: 'paint', defaultValue: -1.0, min: -1.0, max: 1.0, sentinelNegative: true },
  { key: 'metallicScale', category: 'paint', defaultValue: 1.0, min: 0.0, max: 3.0 },
  { key: 'fresnelGain', category: 'paint', defaultValue: 1.0, min: 0.0, max: 3.0 },
  { key: 'shutlineDarken', category: 'paint', defaultValue: 1.0, min: 0.0, max: 3.0 },
  { key: 'aoStrength', category: 'paint', defaultValue: 1.0, min: 0.0, max: 3.0 },
  // Glass / Lamps
  { key: 'glassTintScale', category: 'glass', defaultValue: 1.0, min: 0.0, max: 4.0 },
  { key: 'glassOpacity', category: 'glass', defaultValue: -1.0, min: -1.0, max: 1.0, sentinelNegative: true },
  { key: 'glassReflectGain', category: 'glass', defaultValue: 1.0, min: 0.0, max: 4.0 },
  { key: 'glassTransmission', category: 'glass', defaultValue: 1.0, min: 0.0, max: 4.0 },
  { key: 'lampGlowGain', category: 'glass', defaultValue: 1.0, min: 0.0, max: 4.0 },
  { key: 'drlGain', category: 'glass', defaultValue: 1.0, min: 0.0, max: 4.0 },
  { key: 'lensFresnelGain', category: 'glass', defaultValue: 1.0, min: 0.0, max: 4.0 },
  // Reflections / FX
  { key: 'envReflectGain', category: 'fx', defaultValue: 1.0, min: 0.0, max: 4.0 },
  { key: 'podiumReflGain', category: 'fx', defaultValue: 1.0, min: 0.0, max: 4.0 },
  { key: 'podiumReflBlur', category: 'fx', defaultValue: 1.0, min: 0.0, max: 4.0 },
  { key: 'smokeGain', category: 'fx', defaultValue: 1.0, min: 0.0, max: 4.0 },
  { key: 'flameGain', category: 'fx', defaultValue: 1.0, min: 0.0, max: 4.0 },
  { key: 'scorchGain', category: 'fx', defaultValue: 1.0, min: 0.0, max: 4.0 },
] as const

const SPEC_BY_KEY = new Map<string, WorkbenchKnobSpec>(WORKBENCH_KNOB_SPECS.map((s) => [s.key, s]))

export const WORKBENCH_KNOB_KEYS: readonly WorkbenchKnobKey[] = WORKBENCH_KNOB_SPECS.map((s) => s.key)

/** Neutral default knob values (bit-identical to stock engine rendering). */
export function defaultWorkbenchKnobs(): WorkbenchKnobs {
  return {
    exposure: 1.0,
    sunIntensity: 1.0,
    ambientScale: 1.0,
    tubeIntensity: 1.0,
    pointIntensity: 1.0,
    contactShadowStrength: 1.0,
    floorGloss: -1.0,
    floorRoughMin: -1.0,
    floorRoughMax: -1.0,
    voidFadeStart: -1.0,
    voidFadeEnd: -1.0,
    neonWallGain: 1.0,
    paintRoughScale: 1.0,
    paintRoughBias: 0.0,
    clearcoatStrength: 1.0,
    clearcoatRough: -1.0,
    metallicScale: 1.0,
    fresnelGain: 1.0,
    shutlineDarken: 1.0,
    aoStrength: 1.0,
    glassTintScale: 1.0,
    glassOpacity: -1.0,
    glassReflectGain: 1.0,
    glassTransmission: 1.0,
    lampGlowGain: 1.0,
    drlGain: 1.0,
    lensFresnelGain: 1.0,
    envReflectGain: 1.0,
    podiumReflGain: 1.0,
    podiumReflBlur: 1.0,
    smokeGain: 1.0,
    flameGain: 1.0,
    scorchGain: 1.0,
  }
}

export function isWorkbenchKnobsNeutral(knobs: WorkbenchKnobs): boolean {
  for (let i = 0; i < WORKBENCH_KNOB_SPECS.length; i++) {
    const spec = WORKBENCH_KNOB_SPECS[i]
    const v = knobs[spec.key]
    if (spec.sentinelNegative) {
      if (v >= 0) return false
    } else if (Math.abs(v - spec.defaultValue) > 1e-6) {
      return false
    }
  }
  return true
}

/** Validates and applies a partial knob patch onto `target`, throwing on unknown keys or non-finite values. */
export function applyWorkbenchKnobsPatch(target: WorkbenchKnobs, patch: Record<string, unknown>): WorkbenchKnobs {
  const next: WorkbenchKnobs = { ...target }
  for (const [k, raw] of Object.entries(patch)) {
    const spec = SPEC_BY_KEY.get(k)
    if (!spec) {
      throw new Error(`Unknown workbench knob "${k}". Valid knobs: ${WORKBENCH_KNOB_KEYS.join(', ')}`)
    }
    if (raw === null) {
      next[spec.key] = spec.defaultValue
      continue
    }
    const n = typeof raw === 'number' ? raw : Number(raw)
    if (!Number.isFinite(n)) {
      throw new Error(`Workbench knob "${k}" must be a finite number (got ${String(raw)})`)
    }
    next[spec.key] = Math.max(spec.min, Math.min(spec.max, n))
  }
  return next
}

/** 10 vec4f = 40 floats = 160 bytes, 16-byte aligned for WGSL uniform buffers. */
export const WORKBENCH_KNOBS_FLOATS = 40
export const WORKBENCH_KNOBS_BYTES = WORKBENCH_KNOBS_FLOATS * 4

/** Packs `WorkbenchKnobs` into a 160-byte Float32Array matching `WORKBENCH_KNOBS_STRUCT`. */
export function packWorkbenchKnobs(knobs: WorkbenchKnobs, out = new Float32Array(WORKBENCH_KNOBS_FLOATS)): Float32Array<ArrayBuffer> {
  const active = isWorkbenchKnobsNeutral(knobs) ? 0.0 : 1.0
  // lighting0: exposure, sunIntensity, ambientScale, tubeIntensity
  out[0] = knobs.exposure
  out[1] = knobs.sunIntensity
  out[2] = knobs.ambientScale
  out[3] = knobs.tubeIntensity
  // lighting1: pointIntensity, contactShadowStrength, floorGloss, neonWallGain
  out[4] = knobs.pointIntensity
  out[5] = knobs.contactShadowStrength
  out[6] = knobs.floorGloss
  out[7] = knobs.neonWallGain
  // floorVoid: floorRoughMin, floorRoughMax, voidFadeStart, voidFadeEnd
  out[8] = knobs.floorRoughMin
  out[9] = knobs.floorRoughMax
  out[10] = knobs.voidFadeStart
  out[11] = knobs.voidFadeEnd
  // paint0: paintRoughScale, paintRoughBias, clearcoatStrength, clearcoatRough
  out[12] = knobs.paintRoughScale
  out[13] = knobs.paintRoughBias
  out[14] = knobs.clearcoatStrength
  out[15] = knobs.clearcoatRough
  // paint1: metallicScale, fresnelGain, shutlineDarken, aoStrength
  out[16] = knobs.metallicScale
  out[17] = knobs.fresnelGain
  out[18] = knobs.shutlineDarken
  out[19] = knobs.aoStrength
  // glass0: glassTintScale, glassOpacity, glassReflectGain, glassTransmission
  out[20] = knobs.glassTintScale
  out[21] = knobs.glassOpacity
  out[22] = knobs.glassReflectGain
  out[23] = knobs.glassTransmission
  // lamps0: lampGlowGain, drlGain, lensFresnelGain, envReflectGain
  out[24] = knobs.lampGlowGain
  out[25] = knobs.drlGain
  out[26] = knobs.lensFresnelGain
  out[27] = knobs.envReflectGain
  // fx0: podiumReflGain, podiumReflBlur, smokeGain, flameGain
  out[28] = knobs.podiumReflGain
  out[29] = knobs.podiumReflBlur
  out[30] = knobs.smokeGain
  out[31] = knobs.flameGain
  // fx1: scorchGain, active, 0, 0
  out[32] = knobs.scorchGain
  out[33] = active
  out[34] = 0.0
  out[35] = 0.0
  // reserved
  out[36] = 0.0
  out[37] = 0.0
  out[38] = 0.0
  out[39] = 0.0
  return out as Float32Array<ArrayBuffer>
}

export const WORKBENCH_KNOBS_STRUCT = /* wgsl */ `
struct WorkbenchKnobs {
  // x: exposure, y: sunIntensity, z: ambientScale, w: tubeIntensity
  lighting0: vec4f,
  // x: pointIntensity, y: contactShadowStrength, z: floorGloss (<0 default), w: neonWallGain
  lighting1: vec4f,
  // x: floorRoughMin (<0 default), y: floorRoughMax (<0 default), z: voidFadeStart (<0 default), w: voidFadeEnd (<0 default)
  floorVoid: vec4f,
  // x: paintRoughScale, y: paintRoughBias, z: clearcoatStrength, w: clearcoatRough (<0 default)
  paint0: vec4f,
  // x: metallicScale, y: fresnelGain, z: shutlineDarken, w: aoStrength
  paint1: vec4f,
  // x: glassTintScale, y: glassOpacity (<0 default), z: glassReflectGain, w: glassTransmission
  glass0: vec4f,
  // x: lampGlowGain, y: drlGain, z: lensFresnelGain, w: envReflectGain
  lamps0: vec4f,
  // x: podiumReflGain, y: podiumReflBlur, z: smokeGain, w: flameGain
  fx0: vec4f,
  // x: scorchGain, y: active (>0.5 when any override is non-default), z: pad, w: pad
  fx1: vec4f,
  reserved: vec4f,
}
`

export interface WorkbenchKnobsGpu {
  readonly buffer: GPUBuffer
  readonly values: WorkbenchKnobs
  readonly active: boolean
  patch(patch: Record<string, unknown>): WorkbenchKnobs
  reset(): WorkbenchKnobs
  get(): WorkbenchKnobs
  destroy(): void
}

/** Creates a GPU-backed uniform buffer holding `WorkbenchKnobs`, uploaded only on `patch()` / `reset()`. */
export function createWorkbenchKnobs(device: GPUDevice): WorkbenchKnobsGpu {
  let current = defaultWorkbenchKnobs()
  let active = false
  const scratch = new Float32Array(WORKBENCH_KNOBS_FLOATS)
  const buffer = device.createBuffer({
    label: 'workbench-knobs',
    size: WORKBENCH_KNOBS_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const upload = () => {
    active = !isWorkbenchKnobsNeutral(current)
    packWorkbenchKnobs(current, scratch)
    device.queue.writeBuffer(buffer, 0, scratch)
  }
  upload()
  return {
    get buffer() { return buffer },
    get values() { return current },
    get active() { return active },
    patch(p) {
      current = applyWorkbenchKnobsPatch(current, p)
      upload()
      return { ...current }
    },
    reset() {
      current = defaultWorkbenchKnobs()
      upload()
      return { ...current }
    },
    get() {
      return { ...current }
    },
    destroy() {
      buffer.destroy()
    },
  }
}
