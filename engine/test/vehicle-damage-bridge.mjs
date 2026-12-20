// Regression test for Wave 1 · W1.3a (#2179):
//   1. WGSL ABI parity (`SculptedCrashMeta` 16-float layout + `SCULPTED_CRASH_DEFORM` override +
//      `@group(0) @binding(10,11,24,25)` / `@group(1) @binding(2,3,4,5)` bindings), vehicle-agnostic
//      hygiene across all bridge/runtime/composer files, and 0 `pipeline-registry-lint` violations.
//   2. Exact GLB-meter <-> fine-cell coordinate transform alignment with `vehicle-damage-map.ts`
//      across multiple vehicle manifests (Valor Duelist, synthetic second fastback, scalar fit + low offset).
//   3. Per-car `rgba16float` 3D crash-grid texture cache lifecycle with real `core.wasm`
//      (`buildCrashField` / `showCrashGrid` / `hideCrashGrid`):
//      - Intact (`impactCount === 0`) allocates zero per-car textures; shared 1x1x1 fallback + linear clamp sampler.
//      - Impact creates 3D `rgba16float` texture, registers CPU mirror, sets 1-frame `prevCrashGrid` TAA snapshot.
//      - Steady frames hit cache with zero uploads/allocations and advance `prevDiffers -> false`.
//      - Revision bump obeys rebuild pacing, rotates prior texture to `prevCrashGrid` for 1 frame, then destroys it.
//      - `repairEpoch` jump bypasses pacing; full repair & idle TTL eviction destroy textures and clear CPU mirror.
//      - `setCrashTier(true)` halfRes rebuilds cleanly; `destroy()` yields strictly 0 leaked GPU textures.
//   4. End-to-end `sculpted-car-runtime.ts` + `husk-street.ts` intact vs damaged partitioning:
//      - `warm()` prewarms ALL intact & damaged Early-Z color + shadow (+ optional dither) pipelines with
//        `warmPhase: 'first5m'` and `SCULPTED_CRASH_DEFORM` specialization (`0` intact, `1` damaged); 0 late compiles.
//      - Intact cars stay contiguously batched in 1 instanced draw call on intact Early-Z pipelines binding the shared
//        1x1x1 fallback texture with zero per-car bind-group churn.
//      - Damaged cars (`impactCount > 0`) route to per-car damaged pipelines binding each car's own distinct 3D
//        `crashGrid` texture for BOTH color (solid, velocity, glass, aux) AND shadow passes, with steady-state zero
//        bind-group churn and exact `SculptedCrashMeta` uploads.
//      - Repair returns car to intact batch and destroys its 3D texture; `unload()` leaks 0 GPU textures.
//   5. Optional `--gpu` mode: validates real Dawn WebGPU compilation & creation of ALL 22 intact + damaged
//      color/velocity/glass/aux/dither/shadow pipelines, validates a W1.3b-shaped `prevCrashGrid` override
//      in COLOR + SHADOW, and executes real Dawn color/velocity/glass/aux/shadow render passes drawing both
//      an intact car and a real `core.wasm`-damaged sculpted car with 0 validation errors.
//
//   node engine/test/vehicle-damage-bridge.mjs [--gpu]

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { lintSource } from '../../scripts/pipeline-registry-lint.mjs'
import {
  crashGridShown,
  setCrashTier,
  VehicleDeformation,
} from '../page/crash-field.ts'
import { useFineCore } from '../page/fine-core.ts'
import { FINE_LOOK_PER } from '../page/hero-limits.mjs'
import { createHuskStreet } from '../page/husk-street.ts'
import { SCULPTED_PANE_ID, SCULPTED_PART_ID } from '../page/sculpted-car-decode.ts'
import {
  registerSculptedCar,
  sculptedCarFit,
  VALOR_DUELIST_MANIFEST,
} from '../page/sculpted-car-manifest.ts'
import { createSculptedCarRuntime } from '../page/sculpted-car-runtime.ts'
import {
  SCULPTED_BINDINGS,
  SCULPTED_CAR_COLOR_WGSL,
  SCULPTED_CAR_SHADOW_WGSL,
} from '../page/sculpted-car-shader.ts'
import {
  composeSculptedCarShaders,
  SCULPTED_DAMAGE_PREV_VERTEX_FALLBACK_WGSL,
} from '../page/vehicle-pbr-compose.ts'
import { VEHICLE_DAMAGE_WGSL } from '../page/vehicle-damage-wgsl.ts'
import {
  computeSculptedCrashTransform,
  createVehicleDamageBridge,
  DEFAULT_CRASH_KEEP_FRAMES,
  DEFAULT_CRASH_REBUILD_GAP,
  extractCarDeformState,
  isCarCrashDamaged,
  SCULPTED_CRASH_META_LAYOUT,
  SCULPTED_CRASH_META_WORDS,
  writeIntactCrashMeta,
  writeSculptedCrashMeta,
} from '../page/vehicle-damage-bridge.ts'
import {
  crashFineDeltaToGlbMeters,
  glbMetersToCrashFineCell,
  sculptedCrashRestBox,
} from '../page/vehicle-damage-map.ts'

const here = dirname(fileURLToPath(import.meta.url))
const ok = (msg) => console.log(`  ok   ${msg}`)
const runGpu = process.argv.includes('--gpu')

function parseWgslStructLayout(wgsl, structName) {
  const re = new RegExp(`struct\\s+${structName}\\s*\\{([^}]*)\\}`, 'm')
  const match = re.exec(wgsl)
  assert.ok(match, `WGSL missing struct ${structName}`)
  const body = match[1].replace(/\/\/[^\n]*/g, '')
  const entries = body.split(',').map((s) => s.trim()).filter(Boolean)
  const fields = new Map()
  let byteOffset = 0
  let maxAlign = 4
  for (const entry of entries) {
    const fm = /^([A-Za-z_]\w*)\s*:\s*(.+)$/.exec(entry)
    assert.ok(fm, `unparseable field "${entry}" in struct ${structName}`)
    const [, name, rawType] = fm
    const ty = rawType.replace(/\s+/g, '')
    assert.equal(ty, 'vec4f', `expected vec4f in ${structName}.${name}`)
    maxAlign = Math.max(maxAlign, 16)
    byteOffset = Math.ceil(byteOffset / 16) * 16
    fields.set(name, { byteOffset, floatOffset: byteOffset / 4, byteSize: 16, floatSize: 4 })
    byteOffset += 16
  }
  const totalBytes = Math.ceil(byteOffset / maxAlign) * maxAlign
  return { fields, totalBytes, totalFloats: totalBytes / 4 }
}

// ── 1. WGSL ABI parity, bindings, vehicle-agnostic hygiene & pipeline-registry-lint ──
{
  assert.equal(SCULPTED_CRASH_META_WORDS, 16)
  assert.equal(SCULPTED_CRASH_META_LAYOUT.TOTAL_WORDS, 16)
  assert.equal((SCULPTED_CRASH_META_WORDS * 4) % 16, 0)

  for (const [label, wgsl] of [['COLOR', SCULPTED_CAR_COLOR_WGSL], ['SHADOW', SCULPTED_CAR_SHADOW_WGSL]]) {
    const layout = parseWgslStructLayout(wgsl, 'SculptedCrashMeta')
    assert.equal(layout.totalFloats, SCULPTED_CRASH_META_WORDS, `${label}: SculptedCrashMeta float count`)
    assert.equal(layout.totalBytes, SCULPTED_CRASH_META_WORDS * 4, `${label}: SculptedCrashMeta byte size`)
    assert.equal(layout.fields.get('crashOriginScale')?.floatOffset, SCULPTED_CRASH_META_LAYOUT.ORIGIN_SCALE_OFFSET)
    assert.equal(layout.fields.get('crashDimsTexel')?.floatOffset, SCULPTED_CRASH_META_LAYOUT.DIMS_TEXEL_OFFSET)
    assert.equal(layout.fields.get('crashFlags')?.floatOffset, SCULPTED_CRASH_META_LAYOUT.FLAGS_OFFSET)
    assert.equal(layout.fields.get('prevDimsTexel')?.floatOffset, SCULPTED_CRASH_META_LAYOUT.PREV_DIMS_TEXEL_OFFSET)
    assert.ok(wgsl.includes('override SCULPTED_CRASH_DEFORM: bool = false;'), `${label}: SCULPTED_CRASH_DEFORM override present`)
  }

  assert.ok(SCULPTED_CAR_COLOR_WGSL.includes('@group(0) @binding(10) var crashGrid: texture_3d<f32>;'))
  assert.ok(SCULPTED_CAR_COLOR_WGSL.includes('@group(0) @binding(11) var crashSampler: sampler;'))
  assert.ok(SCULPTED_CAR_COLOR_WGSL.includes('@group(0) @binding(24) var<storage, read> sculptedCrashMeta: array<SculptedCrashMeta>;'))
  assert.ok(SCULPTED_CAR_COLOR_WGSL.includes('@group(0) @binding(25) var prevCrashGrid: texture_3d<f32>;'))
  assert.ok(SCULPTED_CAR_SHADOW_WGSL.includes('@group(1) @binding(2) var crashGrid: texture_3d<f32>;'))
  assert.ok(SCULPTED_CAR_SHADOW_WGSL.includes('@group(1) @binding(3) var crashSampler: sampler;'))
  assert.ok(SCULPTED_CAR_SHADOW_WGSL.includes('@group(1) @binding(4) var<storage, read> sculptedPose: array<SculptedPose>;'))
  assert.ok(SCULPTED_CAR_SHADOW_WGSL.includes('@group(1) @binding(5) var<storage, read> sculptedCrashMeta: array<SculptedCrashMeta>;'))

  assert.equal(SCULPTED_BINDINGS.CRASH_GRID_TEX, 10)
  assert.equal(SCULPTED_BINDINGS.CRASH_SAMPLER, 11)
  assert.equal(SCULPTED_BINDINGS.CRASH_META_STORAGE, 24)
  assert.equal(SCULPTED_BINDINGS.PREV_CRASH_GRID_TEX, 25)
  assert.equal(SCULPTED_BINDINGS.SHADOW_CRASH_GRID_TEX, 2)
  assert.equal(SCULPTED_BINDINGS.SHADOW_CRASH_SAMPLER, 3)
  assert.equal(SCULPTED_BINDINGS.SHADOW_POSE_STORAGE, 4)
  assert.equal(SCULPTED_BINDINGS.SHADOW_CRASH_META_STORAGE, 5)

  // M1: COLOR-only `vehicleDamagePrevPosition` hook for W1.3b TAA crumple velocity (absent in SHADOW).
  assert.ok(SCULPTED_DAMAGE_PREV_VERTEX_FALLBACK_WGSL.includes('fn vehicleDamagePrevPosition('))
  assert.ok(SCULPTED_CAR_COLOR_WGSL.includes('fn vehicleDamagePrevPosition('), 'COLOR exposes vehicleDamagePrevPosition fallback stub')
  assert.ok(
    SCULPTED_CAR_COLOR_WGSL.includes('if (SCULPTED_CRASH_DEFORM && sculptedCrashMeta[car].crashFlags.z > 0.5)'),
    'vs_sculpted gates vehicleDamagePrevPosition behind SCULPTED_CRASH_DEFORM && crashFlags.z > 0.5',
  )
  assert.ok(
    SCULPTED_CAR_COLOR_WGSL.includes('let prev = u.prevVP * (sculptedPose[car].last[boneIdx] * vec4f(prevPoint, 1.0));'),
    'vs_sculpted computes TAA previous clip position from prevPoint',
  )
  assert.equal(SCULPTED_CAR_SHADOW_WGSL.includes('prevCrashGrid'), false, 'SHADOW must never declare or reference prevCrashGrid')
  assert.equal(SCULPTED_CAR_SHADOW_WGSL.includes('vehicleDamagePrevPosition'), false, 'SHADOW must never declare or call vehicleDamagePrevPosition')

  // Verify W1.3b can define `fn vehicleDamagePrevPosition(` solely inside `VEHICLE_DAMAGE_WGSL`
  // (without editing `vehicle-pbr-compose.ts`) and the composer suppresses the fallback stub automatically!
  const w13bPrevFn = `
fn vehicleDamagePrevPosition(
  p: vec3f,
  ids: vec4u,
  car: u32,
  bodyPose: mat4x4f,
  bonePose: mat4x4f,
  tireDamage: vec4f,
  currentPos: vec3f,
) -> vec3f {
  let _meta = sculptedCrashMeta[car].prevDimsTexel;
  let _s = textureSampleLevel(prevCrashGrid, crashSampler, vec3f(0.5), 0.0);
  return currentPos + _s.xyz * 0.0 + vec3f(_meta.x * 0.0);
}
`
  const composedW13b = composeSculptedCarShaders({ damage: VEHICLE_DAMAGE_WGSL + w13bPrevFn })
  assert.equal(
    (composedW13b.color.match(/fn\s+vehicleDamagePrevPosition\s*\(/g) ?? []).length,
    1,
    'defining vehicleDamagePrevPosition in VEHICLE_DAMAGE_WGSL suppresses fallback stub cleanly (no duplicate symbol)',
  )
  assert.equal(composedW13b.shadow.includes('vehicleDamagePrevPosition'), false, 'W1.3b COLOR-only hook never leaks into SHADOW')
  const composedOverride = composeSculptedCarShaders({ damagePrevVertex: w13bPrevFn })
  assert.equal(
    (composedOverride.color.match(/fn\s+vehicleDamagePrevPosition\s*\(/g) ?? []).length,
    1,
    'explicit damagePrevVertex override replaces fallback stub cleanly',
  )

  // m2: Intact cars with intact tires skip `vehicleDamageVertex` completely in both COLOR and SHADOW,
  // and `vehicle-pbr-compose.ts` documents the `if (SCULPTED_CRASH_DEFORM)` contract for W1.3b crash sampling.
  const colorVsBody = SCULPTED_CAR_COLOR_WGSL.slice(SCULPTED_CAR_COLOR_WGSL.indexOf('fn vs_sculpted('))
  const shadowVsBody = SCULPTED_CAR_SHADOW_WGSL.slice(SCULPTED_CAR_SHADOW_WGSL.indexOf('fn vs_sculpted_shadow('))
  assert.ok(colorVsBody.includes('if (deformOn) {\n    let deform = vehicleDamageVertex('), 'COLOR vs_sculpted skips vehicleDamageVertex when !deformOn')
  assert.ok(shadowVsBody.includes('if (deformOn) {\n    let deform = vehicleDamageVertex('), 'SHADOW vs_sculpted_shadow skips vehicleDamageVertex when !deformOn')

  // Vehicle-agnostic hygiene + pipeline-registry-lint compliance.
  const banned = ['Valor Duelist', 'valor_duelist', 'Marconi', 'marconi_3', 'globalThis.valor', 'VD.I', 'VLR', '37.46512555', 'vs_valor', 'fs_valor']
  for (const rel of ['engine/page/vehicle-damage-bridge.ts', 'engine/page/sculpted-car-runtime.ts', 'engine/page/vehicle-pbr-compose.ts']) {
    const src = readFileSync(join(here, '../..', rel), 'utf8')
    if (rel === 'engine/page/vehicle-pbr-compose.ts') {
      assert.ok(src.includes('if (SCULPTED_CRASH_DEFORM)'), 'vehicle-pbr-compose.ts documents SCULPTED_CRASH_DEFORM guard for W1.3b crash sampling')
    }
    for (const tok of banned) {
      assert.equal(src.includes(tok), false, `${rel} must remain vehicle-agnostic (found "${tok}")`)
    }
    const violations = lintSource(rel, src)
    assert.equal(violations.length, 0, `${rel} must have 0 pipeline-registry-lint violations (got ${JSON.stringify(violations)})`)
  }
  const streetSrc = readFileSync(join(here, '../page/husk-street.ts'), 'utf8')
  assert.equal(lintSource('engine/page/husk-street.ts', streetSrc).length, 0, 'husk-street.ts must have 0 pipeline-registry-lint violations')

  // Verify `wgsl-dawn-check.mjs` includes sculpted COLOR + SHADOW Dawn compilation probes.
  const dawnSrc = readFileSync(join(here, '../../games/voxels-world/test/wgsl-dawn-check.mjs'), 'utf8')
  assert.ok(dawnSrc.includes('SCULPTED_CAR_COLOR: SCULPTED_CAR_COLOR_WGSL'))
  assert.ok(dawnSrc.includes('SCULPTED_CAR_SHADOW: SCULPTED_CAR_SHADOW_WGSL'))
  ok('SculptedCrashMeta ABI parity, override/bindings, vehicle-agnostic hygiene & 0 pipeline-registry-lint violations')
}

// ── 2. Exact GLB-meter <-> fine-cell coordinate alignment with `vehicle-damage-map.ts` ──
{
  const syntheticFastbackManifest = { lengthMm: 4720, authoredLengthMeters: 4.61 }
  const cases = [
    { label: 'valor-default', fit: VALOR_DUELIST_MANIFEST, coarse: [47, 13, 21], per: FINE_LOOK_PER, low: [0, 0, 0] },
    { label: 'valor-fit', fit: sculptedCarFit(VALOR_DUELIST_MANIFEST), coarse: [47, 13, 21], per: 4, low: [0, 0, 0] },
    { label: 'second-fastback-offset', fit: syntheticFastbackManifest, coarse: [47, 15, 20], per: 4, low: [2, 1, -1] },
    { label: 'scalar-halfper', fit: 1.03125, coarse: [44, 14, 19], per: 2, low: [-1.5, 0.5, 1.25] },
  ]
  const pts = [
    [0, 0, 0],
    [2.37, 0.62, 0.0],
    [-2.18, 0.45, -0.94],
    [1.55, 0.36, 0.81],
    [-1.40, 1.28, -0.62],
  ]
  for (const c of cases) {
    const fineSize = new Float64Array([c.coarse[0] * c.per, c.coarse[1] * c.per, c.coarse[2] * c.per])
    const tr = computeSculptedCrashTransform(c.fit, c.coarse, { per: c.per, fineSize }, c.low)
    assert.ok(tr, `${c.label}: valid transform`)
    for (const p of pts) {
      const refFine = glbMetersToCrashFineCell(p, c.fit, c.coarse, c.per, c.low)
      const gpuFine = [
        tr.crashOrigin[0] + p[0] * tr.crashScale,
        tr.crashOrigin[1] + p[1] * tr.crashScale,
        tr.crashOrigin[2] + p[2] * tr.crashScale,
      ]
      for (let a = 0; a < 3; a++) {
        assert.ok(Math.abs(gpuFine[a] - refFine[a]) < 1e-11, `${c.label}: GPU affine origin+p*scale matches glbMetersToCrashFineCell axis ${a}`)
      }
      const dispFine = [4.5, -1.75, 2.25]
      const refDeltaM = crashFineDeltaToGlbMeters(dispFine, c.fit, c.per)
      for (let a = 0; a < 3; a++) {
        assert.ok(Math.abs(dispFine[a] / tr.crashScale - refDeltaM[a]) < 1e-12, `${c.label}: displacement fine->meter scale matches`)
      }
    }
    // Fallback to state.fineSize/per when carSize is omitted/invalid.
    const fromState = computeSculptedCrashTransform(c.fit, null, { per: c.per, fineSize }, c.low)
    assert.ok(fromState)
    for (let a = 0; a < 3; a++) {
      assert.ok(Math.abs(fromState.crashOrigin[a] - tr.crashOrigin[a]) < 1e-11)
    }
    assert.ok(Math.abs(fromState.crashScale - tr.crashScale) < 1e-11)
  }

  // `writeSculptedCrashMeta` writes exact lanes and fails closed on invalid inputs.
  const metaBuf = new Float32Array(SCULPTED_CRASH_META_WORDS * 2)
  const tr0 = computeSculptedCrashTransform(VALOR_DUELIST_MANIFEST, [48, 14, 21], { per: 4, fineSize: new Float64Array([192, 56, 84]) })
  assert.ok(tr0)
  const wrote = writeSculptedCrashMeta(
    metaBuf,
    SCULPTED_CRASH_META_WORDS,
    { dims: [48, 14, 21], texel: 4, detail: true, scuff: 0.42, prevDims: [1, 1, 1], prevTexel: 1, prevDiffers: true },
    tr0,
  )
  assert.equal(wrote, true)
  const o = SCULPTED_CRASH_META_WORDS
  assert.ok(Math.abs(metaBuf[o + 0] - tr0.crashOrigin[0]) < 1e-4)
  assert.ok(Math.abs(metaBuf[o + 3] - tr0.crashScale) < 1e-4)
  assert.equal(metaBuf[o + 4], 48)
  assert.equal(metaBuf[o + 5], 14)
  assert.equal(metaBuf[o + 6], 21)
  assert.equal(metaBuf[o + 7], 4)
  assert.equal(metaBuf[o + 8], 1) // hasDamage
  assert.equal(metaBuf[o + 9], 1) // detail
  assert.equal(metaBuf[o + 10], 1) // prevDiffers
  assert.ok(Math.abs(metaBuf[o + 11] - 0.42) < 1e-5)
  assert.equal(metaBuf[o + 12], 1)
  assert.equal(metaBuf[o + 15], 1)

  // Explicit `prevDiffersOverride = false` suppresses `crashFlags.z` and syncs `prevDimsTexel` to current dims/texel.
  const wroteSuppressed = writeSculptedCrashMeta(
    metaBuf,
    o,
    { dims: [48, 14, 21], texel: 4, detail: true, scuff: 0.42, prevDims: [1, 1, 1], prevTexel: 1, prevDiffers: true },
    tr0,
    false,
  )
  assert.equal(wroteSuppressed, true)
  assert.equal(metaBuf[o + 10], 0, 'prevDiffersOverride=false clears crashFlags.z')
  assert.equal(metaBuf[o + 12], 48, 'prevDiffersOverride=false syncs prevDims.x to current dims.x')
  assert.equal(metaBuf[o + 15], 4, 'prevDiffersOverride=false syncs prevTexel to current texel')

  assert.equal(writeSculptedCrashMeta(metaBuf, o, { dims: [1, 1, 1], texel: 4, detail: true, scuff: 0, prevDims: [1, 1, 1], prevTexel: 1, prevDiffers: false }, tr0), false)
  assert.equal(metaBuf[o + SCULPTED_CRASH_META_LAYOUT.FLAGS_OFFSET], 0, 'failed meta write clears hasDamage to 0')
  writeIntactCrashMeta(metaBuf, 0)
  assert.equal(metaBuf.subarray(0, SCULPTED_CRASH_META_WORDS).every((v) => v === 0), true)
  ok('GLB-meter <-> fine-cell GPU crash transform matches vehicle-damage-map.ts across manifests')
}

// ── Shared GPU mock harness with strict texture/bindGroup/pipeline accounting ──
const wasmPath = join(here, '../page/core.wasm')
if (!existsSync(wasmPath)) {
  throw new Error(`Missing ${wasmPath}. Run "npm --prefix engine run core" first.`)
}
const wasmBytes = await readFile(wasmPath)
const core = (await WebAssembly.instantiate(wasmBytes, {})).instance.exports
core.fine_cells(1)
useFineCore(core)

if (!('GPUShaderStage' in globalThis)) globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
if (!('GPUBufferUsage' in globalThis)) globalThis.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
if (!('GPUTextureUsage' in globalThis)) globalThis.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }

function createAccountingMockDevice() {
  let nextTexId = 1
  let nextBgId = 1
  const createdTextures = []
  const liveTextures = new Set()
  const destroyedTextures = new Set()
  const textureWrites = []
  const bufferUploads = new Map()
  const samplers = []
  const bindGroupLayouts = []
  const bindGroups = []
  const pipelineDescs = new Map()
  let pipelineCreateCount = 0

  const flushWork = async () => {
    await Promise.resolve()
    await Promise.resolve()
  }

  const device = {
    limits: { minStorageBufferOffsetAlignment: 256 },
    queue: {
      writeBuffer(buf, _dstOff, data, dataOff = 0, byteLen) {
        const ab = data instanceof ArrayBuffer ? data : data.buffer
        const baseOff = data instanceof ArrayBuffer ? dataOff : data.byteOffset + dataOff
        const len = byteLen ?? (data.byteLength - dataOff)
        bufferUploads.set(buf.label, new Float32Array(ab.slice(baseOff, baseOff + len)))
      },
      writeTexture(dst, data, layout, size) {
        textureWrites.push({
          texture: dst.texture,
          byteLength: data.byteLength,
          bytesPerRow: layout.bytesPerRow,
          rowsPerImage: layout.rowsPerImage,
          size: Array.isArray(size) ? [...size] : [size.width, size.height, size.depthOrArrayLayers ?? 1],
          snapshot: data instanceof Uint16Array ? data.slice() : null,
        })
      },
      onSubmittedWorkDone: () => Promise.resolve(),
    },
    createBuffer: ({ label = '', size = 4 }) => ({
      label,
      size,
      getMappedRange: (off = 0, len = size - off) => new ArrayBuffer(len),
      unmap() {},
      destroy() {},
    }),
    createTexture(desc) {
      const id = nextTexId++
      const dims = Array.isArray(desc.size)
        ? [desc.size[0], desc.size[1] ?? 1, desc.size[2] ?? 1]
        : [desc.size.width, desc.size.height ?? 1, desc.size.depthOrArrayLayers ?? 1]
      const tex = {
        id,
        label: desc.label ?? '',
        width: dims[0],
        height: dims[1],
        depthOrArrayLayers: dims[2],
        format: desc.format ?? 'rgba8unorm',
        mipLevelCount: desc.mipLevelCount ?? 1,
        dimension: desc.dimension ?? '2d',
        usage: desc.usage ?? 0,
        destroyCount: 0,
        createView(viewDesc = {}) {
          return { texture: tex, label: `${tex.label}-view-${id}`, dimension: viewDesc.dimension ?? tex.dimension }
        },
        destroy() {
          tex.destroyCount++
          assert.equal(tex.destroyCount, 1, `double destroy on GPU texture ${tex.label}#${id}`)
          liveTextures.delete(tex)
          destroyedTextures.add(tex)
        },
      }
      createdTextures.push(tex)
      liveTextures.add(tex)
      return tex
    },
    createSampler(desc = {}) {
      const s = { ...desc }
      samplers.push(s)
      return s
    },
    createBindGroupLayout(desc) {
      bindGroupLayouts.push(desc)
      return desc
    },
    createPipelineLayout(desc) {
      return desc
    },
    createBindGroup(desc) {
      const bg = { id: nextBgId++, label: desc.label ?? '', layout: desc.layout, entries: desc.entries }
      bindGroups.push(bg)
      return bg
    },
    createShaderModule: ({ label }) => ({ label, getCompilationInfo: async () => ({ messages: [] }) }),
    createRenderPipeline(d) {
      pipelineCreateCount++
      pipelineDescs.set(d.label, d)
      return { label: d.label, getBindGroupLayout: () => ({}) }
    },
    async createRenderPipelineAsync(d) {
      pipelineCreateCount++
      pipelineDescs.set(d.label, d)
      return { label: d.label, getBindGroupLayout: () => ({}) }
    },
    createComputePipeline: (d) => ({ label: d.label }),
    createComputePipelineAsync: async (d) => ({ label: d.label }),
  }

  return {
    device,
    createdTextures,
    liveTextures,
    destroyedTextures,
    textureWrites,
    bufferUploads,
    samplers,
    bindGroupLayouts,
    bindGroups,
    pipelineDescs,
    getPipelineCreateCount: () => pipelineCreateCount,
    flushWork,
  }
}

function recordTestImpact(dents, id, coarseSize, localPoint, inwardNormal, speed = 85, push = 42000) {
  const rest = sculptedCrashRestBox(coarseSize)
  const st = dents.recordImpact(
    id,
    {
      pos: [0, 0, 0],
      rot: [0, 0, 0, 1],
      cell: 1 / rest.per,
      born: { com: [0, 0, 0], size: rest.size },
      front: 0,
    },
    localPoint,
    inwardNormal,
    speed,
    push,
  )
  assert.ok(st, `recordImpact must accept speed=${speed} blow for id=${id}`)
  return st
}

// ── 3. Per-car 3D `rgba16float` texture cache lifecycle (create, cache hit, rebuild, prevCrashGrid, repair, eviction, destroy) ──
{
  const mock = createAccountingMockDevice()
  const bridge = createVehicleDamageBridge(mock.device, { rebuildGap: DEFAULT_CRASH_REBUILD_GAP, keepFrames: 12 })
  assert.equal(DEFAULT_CRASH_REBUILD_GAP, 4)
  assert.equal(DEFAULT_CRASH_KEEP_FRAMES, 600)

  // Shared 1x1x1 zero-displacement fallback texture + linear clamp sampler.
  assert.equal(mock.createdTextures.length, 1, 'init allocates only the shared 1x1x1 fallback 3D texture')
  const fbTex = mock.createdTextures[0]
  assert.equal(fbTex.dimension, '3d')
  assert.equal(fbTex.format, 'rgba16float')
  assert.deepEqual([fbTex.width, fbTex.height, fbTex.depthOrArrayLayers], [1, 1, 1])
  assert.equal(mock.textureWrites.length, 1)
  assert.deepEqual([...mock.textureWrites[0].snapshot], [0, 0, 0, 0], 'fallback 1x1x1 texel explicitly zeroed')
  assert.equal(bridge.fallbackView.texture, fbTex)
  assert.equal(bridge.sampler.minFilter, 'linear')
  assert.equal(bridge.sampler.magFilter, 'linear')
  assert.equal(bridge.sampler.addressModeU, 'clamp-to-edge')
  assert.equal(bridge.sampler.addressModeV, 'clamp-to-edge')
  assert.equal(bridge.sampler.addressModeW, 'clamp-to-edge')

  // Intact car -> returns null, creates zero per-car textures.
  const dents = new VehicleDeformation()
  assert.equal(isCarCrashDamaged(undefined), false)
  assert.equal(bridge.acquire(undefined), null)
  assert.equal(mock.createdTextures.length, 1)

  // Frame 1: Car 1 takes first impact -> creates 3D rgba16float texture, sets prevView = fallbackView, prevDiffers = true.
  bridge.beginFrame()
  const st1 = recordTestImpact(dents, 1, [48, 14, 21], [47, 5, 10], [1, 0, 0], 92, 50000)
  assert.equal(isCarCrashDamaged(st1), true)
  const b1 = bridge.acquire(st1)
  assert.ok(b1, 'first impact builds 3D crash-grid texture')
  assert.equal(mock.createdTextures.length, 2, '1 fallback + 1 car crash texture')
  const car1TexA = b1.view.texture
  assert.equal(car1TexA.dimension, '3d')
  assert.equal(car1TexA.format, 'rgba16float')
  assert.ok(b1.dims[0] > 1 && b1.dims[1] > 0 && b1.dims[2] > 0)
  assert.equal(b1.prevView, bridge.fallbackView, 'first impact frame prevCrashGrid is shared 1x1x1 fallback')
  assert.equal(b1.prevDiffers, true, 'first impact frame signals prevDiffers=true for TAA velocity')
  assert.ok(crashGridShown(st1), 'CPU mirror registered via showCrashGrid')
  assert.deepEqual(crashGridShown(st1)?.dims, b1.dims)

  // Same frame second acquire (e.g. shadow + color pass in same frame) -> cache hit, keeps prevDiffers=true.
  const writesAfterB1 = mock.textureWrites.length
  const b1SameFrame = bridge.acquire(st1)
  assert.equal(b1SameFrame?.view, b1.view)
  assert.equal(b1SameFrame?.prevDiffers, true)
  assert.equal(mock.textureWrites.length, writesAfterB1, 'same-frame acquire reuses cached texture without re-upload')

  // Frame 2: steady frame -> prevDiffers advances to false, prevView === view, zero new textures.
  bridge.beginFrame()
  const b1Steady = bridge.acquire(st1)
  assert.equal(b1Steady?.view, b1.view)
  assert.equal(b1Steady?.prevView, b1.view)
  assert.equal(b1Steady?.prevDiffers, false)
  assert.equal(mock.createdTextures.length, 2)

  // Frame 3: second impact within rebuildGap (< 4 frames since builtFrame=1) -> paces rebuild cleanly.
  bridge.beginFrame()
  recordTestImpact(dents, 1, [48, 14, 21], [46, 6, 4], [0.9, 0, -0.4], 78, 35000)
  const b1Paced = bridge.acquire(st1)
  assert.equal(b1Paced?.view, b1.view, 'revision bump within rebuildGap keeps cached texture')
  assert.equal(mock.createdTextures.length, 2)

  // Advance to Frame 5 (`5 - 1 >= 4`): revision bump triggers rebuild, moves texA -> prevCrashGrid for 1 frame!
  bridge.beginFrame() // frame 4
  bridge.beginFrame() // frame 5
  const b1Rebuilt = bridge.acquire(st1)
  assert.ok(b1Rebuilt)
  assert.notEqual(b1Rebuilt.view, b1.view, 'revision bump past rebuildGap creates updated 3D texture')
  const car1TexB = b1Rebuilt.view.texture
  assert.equal(b1Rebuilt.prevView, b1.view, 'rebuild frame preserves previous frame texture as prevCrashGrid')
  assert.equal(b1Rebuilt.prevDiffers, true, 'rebuild frame signals prevDiffers=true for TAA velocity')
  assert.equal(bridge.snapshotFor(st1)?.prevView, b1.view)
  assert.equal(bridge.stats().activeTextures, 1)
  assert.equal(bridge.stats().prevTextures, 1)

  // Frame 6: `beginFrame()` retires texA cleanly via `onSubmittedWorkDone` -> back to 1 live car texture!
  bridge.beginFrame()
  await mock.flushWork()
  assert.equal(car1TexA.destroyCount, 1, 'superseded prevCrashGrid texture destroyed on next frame')
  assert.equal(bridge.stats().prevTextures, 0)
  assert.equal(bridge.stats().activeTextures, 1)
  const b1PostRebuild = bridge.acquire(st1)
  assert.equal(b1PostRebuild?.view, b1Rebuilt.view)
  assert.equal(b1PostRebuild?.prevView, b1Rebuilt.view)
  assert.equal(b1PostRebuild?.prevDiffers, false)

  // Settings change (`setCrashTier(true)` halfRes) bypasses rebuildGap and halves dims / doubles texel.
  try {
    setCrashTier(true)
    const b1Half = bridge.acquire(st1)
    assert.ok(b1Half)
    assert.equal(b1Half.texel, b1Rebuilt.texel * 2, 'halfRes doubles fine cells per texel')
    assert.ok(b1Half.dims[0] < b1Rebuilt.dims[0], 'halfRes shrinks 3D texture dimensions')
    bridge.beginFrame() // retires car1TexB
    await mock.flushWork()
    assert.equal(car1TexB.destroyCount, 1, 'full-res texture retired cleanly after halfRes swap')
  } finally {
    setCrashTier(false)
  }
  const b1Full = bridge.acquire(st1)
  assert.ok(b1Full)
  bridge.beginFrame()
  await mock.flushWork()
  const car1TexFull = b1Full.view.texture

  // Repair + immediate re-impact (`repairEpoch` jump) bypasses rebuildGap and immediately retires pre-repair texture.
  dents.repairVehicle(1)
  recordTestImpact(dents, 1, [48, 14, 21], [2, 5, 10], [-1, 0, 0], 90, 48000)
  const b1AfterRepairHit = bridge.acquire(st1)
  await mock.flushWork()
  assert.ok(b1AfterRepairHit)
  assert.notEqual(b1AfterRepairHit.view, b1Full.view)
  assert.equal(b1AfterRepairHit.prevView, bridge.fallbackView, 'repairEpoch jump resets prevCrashGrid to fallback')
  assert.equal(car1TexFull.destroyCount, 1, 'pre-repair texture destroyed immediately on repairEpoch rebuild')
  const car1TexFinal = b1AfterRepairHit.view.texture

  // Full repair (`impactCount === 0`) immediately destroys GPU texture & clears CPU mirror!
  dents.repairVehicle(1)
  assert.equal(bridge.acquire(st1), null)
  await mock.flushWork()
  assert.equal(car1TexFinal.destroyCount, 1, 'repaired car GPU texture destroyed immediately')
  assert.equal(crashGridShown(st1), undefined, 'CPU mirror cleared on repair')
  assert.equal(bridge.stats().cachedEntries, 0)
  assert.equal(bridge.stats().activeTextures, 0)

  // Idle eviction (`keepFrames = 12`): second car unseen past TTL gets evicted & destroyed cleanly.
  const st2 = recordTestImpact(dents, 2, [46, 15, 20], [44, 5, 10], [1, 0, 0], 88, 44000)
  const b2 = bridge.acquire(st2)
  assert.ok(b2)
  const car2Tex = b2.view.texture
  assert.equal(bridge.stats().activeTextures, 1)
  for (let f = 0; f <= 13; f++) bridge.beginFrame()
  await mock.flushWork()
  assert.equal(car2Tex.destroyCount, 1, 'idle unseen car crash texture evicted and destroyed')
  assert.equal(crashGridShown(st2), undefined, 'evicted car CPU mirror cleared via hideCrashGrid')
  assert.equal(bridge.stats().cachedEntries, 0)
  assert.equal(bridge.stats().evictions, 1)

  // Final teardown destroys shared 1x1x1 fallback + any active textures -> strictly 0 leaks!
  const st3 = recordTestImpact(dents, 3, [48, 14, 21], [47, 5, 10], [1, 0, 0], 85, 42000)
  assert.ok(bridge.acquire(st3))
  bridge.destroy()
  await mock.flushWork()
  const finalStats = bridge.stats()
  assert.equal(finalStats.destroyed, true)
  assert.equal(finalStats.activeTextures, 0)
  assert.equal(finalStats.prevTextures, 0)
  assert.equal(finalStats.pendingDestroyTextures, 0)
  assert.equal(finalStats.createdTextures, finalStats.destroyedTextures, 'every allocated GPU texture destroyed')
  assert.equal(mock.liveTextures.size, 0, 'ZERO leaked GPU textures after bridge.destroy()')
  ok('per-car 3D rgba16float cache lifecycle (create, hit, pacing, prevCrashGrid TAA, halfRes, repair, eviction, 0 leaks)')
}

// ── Synthetic sculpted GLB builder for runtime & husk-street partitioning tests ──
function packGlb(gltfJson, binBytes) {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(gltfJson))
  const jsonPad = (4 - (jsonBytes.length & 3)) & 3
  const binPad = (4 - (binBytes.length & 3)) & 3
  const jsonLen = jsonBytes.length + jsonPad
  const binLen = binBytes.length + binPad
  const total = 12 + 8 + jsonLen + 8 + binLen
  const out = new ArrayBuffer(total)
  const view = new DataView(out)
  const u8 = new Uint8Array(out)
  view.setUint32(0, 0x46546c67, true)
  view.setUint32(4, 2, true)
  view.setUint32(8, total, true)
  view.setUint32(12, jsonLen, true)
  view.setUint32(16, 0x4e4f534a, true)
  u8.set(jsonBytes, 20)
  for (let i = 0; i < jsonPad; i++) u8[20 + jsonBytes.length + i] = 0x20
  const binStart = 20 + jsonLen
  view.setUint32(binStart, binLen, true)
  view.setUint32(binStart + 4, 0x004e4942, true)
  u8.set(binBytes, binStart + 8)
  return out
}

function buildMinimalSculptedGlb() {
  const chunks = []
  const bufferViews = []
  let byteOffset = 0
  const pushView = (bytes) => {
    const pad = (4 - (byteOffset & 3)) & 3
    if (pad) { chunks.push(new Uint8Array(pad)); byteOffset += pad }
    const idx = bufferViews.length
    bufferViews.push({ buffer: 0, byteOffset, byteLength: bytes.byteLength })
    chunks.push(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength))
    byteOffset += bytes.byteLength
    return idx
  }
  const posBv = pushView(new Float32Array([0, 0.5, 0, 0.4, 0.5, 0, 0, 0.9, 0]))
  const norBv = pushView(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]))
  const uvBv = pushView(new Float32Array([0, 0, 1, 0, 0, 1]))
  const idxBv = pushView(new Uint16Array([0, 1, 2]))
  const accessors = [
    { bufferView: posBv, componentType: 5126, count: 3, type: 'VEC3' },
    { bufferView: norBv, componentType: 5126, count: 3, type: 'VEC3' },
    { bufferView: uvBv, componentType: 5126, count: 3, type: 'VEC2' },
    { bufferView: idxBv, componentType: 5123, count: 3, type: 'SCALAR' },
  ]
  const prim = (material) => ({ attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3, material })
  const meshes = [
    { name: 'BodyMesh', primitives: [prim(0)] },
    { name: 'GlassMesh', primitives: [prim(1)] },
    { name: 'CabinMesh', primitives: [prim(2)] },
    { name: 'WheelMesh', primitives: [prim(3)] },
  ]
  const materials = [
    { name: 'BodyPaint', extras: { paint: true }, pbrMetallicRoughness: { baseColorFactor: [0.8, 0.2, 0.15, 1], roughnessFactor: 0.2, metallicFactor: 0.7 } },
    { name: 'GlassPane', extras: { opticalRole: 'solar_glass' }, pbrMetallicRoughness: { baseColorFactor: [0.1, 0.15, 0.2, 1], roughnessFactor: 0.05, metallicFactor: 0 }, extensions: { KHR_materials_transmission: { transmissionFactor: 0.9 } } },
    { name: 'CabinTrim', extras: { cabin: true }, pbrMetallicRoughness: { baseColorFactor: [0.15, 0.15, 0.16, 1], roughnessFactor: 0.8, metallicFactor: 0 } },
    { name: 'WheelAlloy', pbrMetallicRoughness: { baseColorFactor: [0.6, 0.6, 0.62, 1], roughnessFactor: 0.35, metallicFactor: 0.85 } },
  ]
  const nodes = []
  const addNode = (n) => { const id = nodes.length; nodes.push(n); return id }
  const extChildren = [
    addNode({ name: 'Paint_BODY', mesh: 0, extras: { partId: SCULPTED_PART_ID.BODY } }),
    addNode({ name: 'Paint_FRONT_BUMPER', mesh: 0, extras: { partId: SCULPTED_PART_ID.FRONT_BUMPER } }),
    addNode({ name: 'Paint_HOOD', mesh: 0, extras: { partId: SCULPTED_PART_ID.HOOD } }),
    addNode({ name: 'Glass_Windshield', mesh: 1, extras: { partId: SCULPTED_PART_ID.GLASS_FIXED, pane: 'Windshield' } }),
    addNode({
      name: 'Door_FL', translation: [0.85, 0.62, -0.92],
      extras: { anim: 'DOOR_FL', partId: SCULPTED_PART_ID.DOOR_FL, openDegrees: -62 },
      children: [addNode({ name: 'Paint_FL', mesh: 0, extras: { partId: SCULPTED_PART_ID.DOOR_FL } })],
    }),
    addNode({
      name: 'Door_FR', translation: [0.85, 0.62, 0.92],
      extras: { anim: 'DOOR_FR', partId: SCULPTED_PART_ID.DOOR_FR, openDegrees: 62 },
      children: [addNode({ name: 'Paint_FR', mesh: 0, extras: { partId: SCULPTED_PART_ID.DOOR_FR } })],
    }),
  ]
  const wheelChildren = [
    ['FL', [1.55, 0.36, -0.81]],
    ['FR', [1.55, 0.36, 0.81]],
    ['RL', [-1.40, 0.36, -0.81]],
    ['RR', [-1.40, 0.36, 0.81]],
  ].map(([c, t]) =>
    addNode({
      name: `Wheel_${c}`,
      translation: t,
      extras: { corner: c },
      children: [
        addNode({ name: `${c}_Roll`, extras: { detachableWithWheel: true }, children: [addNode({ name: `${c} | Tire`, mesh: 3, extras: { role: 'tire', spins: true } })] }),
        addNode({ name: `${c}_Fixed`, extras: { detachableWithWheel: false }, children: [addNode({ name: `${c} | Brake`, mesh: 3, extras: { role: 'fixed', spins: false } })] }),
      ],
    }),
  )
  const rootNodes = [
    addNode({ name: 'Exterior', children: extChildren }),
    addNode({ name: 'Wheels', children: wheelChildren }),
    addNode({
      name: 'Interior',
      children: [
        addNode({ name: 'Cabin.Fixed', mesh: 2 }),
        addNode({ name: 'Cabin.Steering', translation: [0.27, 0.88, -0.4], extras: { axis: [0.93, 0.36, 0] }, mesh: 2 }),
        addNode({ name: 'Cabin.Tach', translation: [0.6, 0.88, -0.48], extras: { axis: [1, 0, 0] }, mesh: 2 }),
        addNode({ name: 'Cabin.Speed', translation: [0.6, 0.88, -0.28], extras: { axis: [1, 0, 0] }, mesh: 2 }),
        addNode({ name: 'Cabin.Pedal.Accelerator', translation: [0.8, 0.55, -0.25], extras: { axis: [0, 0, 1] }, mesh: 2 }),
        addNode({ name: 'Cabin.Pedal.Brake', translation: [0.76, 0.58, -0.4], extras: { axis: [0, 0, 1] }, mesh: 2 }),
      ],
    }),
  ]
  const binBytes = new Uint8Array(byteOffset)
  let off = 0
  for (const c of chunks) { binBytes.set(c, off); off += c.length }
  return packGlb({
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ name: 'BridgeTestVehicle', nodes: rootNodes }],
    buffers: [{ byteLength: binBytes.byteLength }],
    bufferViews,
    accessors,
    meshes,
    materials,
    nodes,
  }, binBytes)
}

// ── 4. End-to-end `sculpted-car-runtime.ts` & `husk-street.ts` intact vs damaged partitioning & prewarmed pipelines ──
{
  const MODEL_A = 'test_bridge_vehicle_a'
  const MODEL_B = 'test_bridge_vehicle_b'
  const glbBytes = buildMinimalSculptedGlb()
  for (const [id, lengthMm] of [[MODEL_A, 4745], [MODEL_B, 4610]]) {
    registerSculptedCar({
      ...VALOR_DUELIST_MANIFEST,
      id,
      lengthMm,
      assets: {
        near: { urls: [`sculpted/${id}/near.glb`] },
        traffic: { urls: [`sculpted/${id}/traffic.glb`] },
      },
    })
  }

  const origFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => glbBytes.slice(0) })

  const mock = createAccountingMockDevice()
  const recorded = []
  let activePipe = null
  const activeBgs = new Map()
  const mockPass = {
    setPipeline(p) { activePipe = p.label },
    setBindGroup(slot, bg) { activeBgs.set(slot, bg) },
    setVertexBuffer() {},
    setIndexBuffer() {},
    drawIndexed(indexCount, instanceCount, firstIndex, baseVertex, firstInstance) {
      recorded.push({
        pipe: activePipe,
        bg0: activeBgs.get(0),
        bg1: activeBgs.get(1),
        indexCount,
        instanceCount,
        firstIndex,
        firstInstance,
      })
    },
    drawIndexedIndirect() {},
  }
  const bindingOf = (bg, slot) => bg?.entries?.find((e) => e.binding === slot)?.resource

  try {
    const street = createHuskStreet(mock.device, [MODEL_A, MODEL_B], {
      indirect: false,
      warmShadows: true,
      warmVelocity: true,
      sculptedCars: [MODEL_A, MODEL_B],
    })
    await street.warm('rgba16float')
    await street.loadModel(MODEL_A, ['unused.bin'])
    await street.loadModel(MODEL_B, ['unused.bin'])

    // Verify ALL 12 intact + damaged pipelines were prewarmed during `warm()` (0 late compiles allowed after!).
    for (const [key, expectedDeform] of [
      ['solid0', 0], ['solid1', 0], ['glass0', 0], ['glass1', 0], ['aux', 0], ['shadow', 0],
      ['solidDamaged0', 1], ['solidDamaged1', 1], ['glassDamaged0', 1], ['glassDamaged1', 1], ['auxDamaged', 1], ['shadowDamaged', 1],
    ]) {
      const desc = mock.pipelineDescs.get(`sculpted-car-${key}`)
      assert.ok(desc, `missing prewarmed pipeline sculpted-car-${key}`)
      assert.equal(desc.vertex.constants?.SCULPTED_CRASH_DEFORM, expectedDeform, `sculpted-car-${key} vertex SCULPTED_CRASH_DEFORM=${expectedDeform}`)
      if (key !== 'shadow' && key !== 'shadowDamaged' && key !== 'aux' && key !== 'auxDamaged') {
        assert.equal(desc.fragment.constants?.SCULPTED_CRASH_DEFORM, expectedDeform, `sculpted-car-${key} fragment SCULPTED_CRASH_DEFORM=${expectedDeform}`)
      }
    }
    const pipelinesAfterWarm = mock.getPipelineCreateCount()

    const dents = new VehicleDeformation()
    const stDmg1 = recordTestImpact(dents, 101, [48, 14, 21], [47, 5, 10], [1, 0, 0], 95, 55000)
    const stDmg2 = recordTestImpact(dents, 102, [48, 14, 21], [1, 5, 10], [-1, 0, 0], 88, 45000)
    const stDmgB = recordTestImpact(dents, 201, [46, 14, 20], [45, 5, 9], [1, 0, 0], 91, 48000)

    const makeCarPose = (key, x, size, deform) => ({
      key,
      pos: [x, 10, 0],
      rot: [0, 0, 0, 1],
      off: [size[0] * 0.5, 0, size[2] * 0.5],
      size,
      hide: [{ deform, meshDrawn: false }],
      lamps: [0, 0, 1, 1],
    })
    assert.equal(extractCarDeformState(makeCarPose(1, 0, [48, 14, 21], stDmg1)), stDmg1)

    // 3 intact cars + 2 differently damaged cars on MODEL_A, plus 1 damaged car on MODEL_B (vehicle-agnostic!).
    // Deliberately interleave damaged cars between intact cars to prove contiguous intact instanced batching!
    const carsA = [
      makeCarPose(1, 40, [48, 14, 21], undefined),
      makeCarPose(101, 52, [48, 14, 21], stDmg1),
      makeCarPose(2, 65, [48, 14, 21], undefined),
      makeCarPose(102, 78, [48, 14, 21], stDmg2),
      makeCarPose(3, 90, [48, 14, 21], undefined),
    ]
    const carsB = [makeCarPose(201, 50, [46, 14, 20], stDmgB)]

    const cam = { eye: [0, 16, 0], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.5 }
    const dummyBuf = mock.device.createBuffer({ label: 'dummy', size: 256 })
    const dummyTex = mock.device.createTexture({ label: 'dummy-sun', size: [1, 1] })
    const dummySunView = dummyTex.createView()
    const runFrame = (writeVelocity = false, cameraCut = false) => {
      street.collectAll((id, out) => {
        const list = id === MODEL_A ? carsA : id === MODEL_B ? carsB : []
        for (const c of list) out.push(c)
        return out
      }, cam, 1920, 1080)
      const castOk = street.castShadows({
        uniformBuffer: dummyBuf,
        stats: () => ({ sunDir: [0.3, 0.85, 0.42], snappedOrigins: [cam.eye, cam.eye], cascadeRadii: [6000, 12000], cascade0Alone: 6000 }),
      })
      assert.equal(castOk, true)
      recorded.length = 0
      street.recordShadow(mockPass, 0)
      const shadowDraws = [...recorded]

      const prepOk = street.prepare({
        width: 1920, height: 1080, format: 'rgba16float',
        view: cam, prevView: cam, prevAspect: 1920 / 1080,
        ndcJitter: [0, 0], temporal: writeVelocity, writeVelocity, cameraCut,
        sun: [0.3, 0.85, 0.42, 1], sunColour: [1, 0.95, 0.9, 1], ambient: [0.2, 0.25, 0.3, 1],
        tubeLights: dummyBuf, knobs: dummyBuf,
        world: { globals: dummyBuf, sunMap: dummySunView, localLights: dummyBuf },
        rain: 0,
      })
      assert.equal(prepOk, true)
      recorded.length = 0
      street.record(mockPass)
      const solidDraws = [...recorded]
      recorded.length = 0
      street.recordGlass(mockPass)
      const glassDraws = [...recorded]
      recorded.length = 0
      street.recordAux(mockPass)
      const auxDraws = [...recorded]
      return { solidDraws, glassDraws, auxDraws, shadowDraws }
    }

    // Frame 1 (non-velocity, FIRST SIGHT of already-dented cars 101/102/201):
    // Intact batching, distinct per-car 3D textures across solid/glass/aux/shadow, and NO false prevDiffers smear on first sight!
    const f1 = runFrame(false)
    assert.equal(mock.getPipelineCreateCount(), pipelinesAfterWarm, 'ZERO late pipeline compiles during draw or shadow passes')

    const intactSolid = f1.solidDraws.filter((d) => d.pipe === 'sculpted-car-solid0')
    const damagedSolid = f1.solidDraws.filter((d) => d.pipe === 'sculpted-car-solidDamaged0')
    assert.ok(intactSolid.length > 0, 'intact cars draw on sculpted-car-solid0')
    assert.ok(damagedSolid.length > 0, 'damaged cars draw on sculpted-car-solidDamaged0')
    // All 3 intact cars on MODEL_A collapse into ONE instanced draw (`instanceCount === 3`) despite interleaved damaged cars!
    assert.equal(intactSolid.every((d) => d.instanceCount === 3), true, '3 intact cars stay batched in 1 instanced draw call')
    const intactCrashTex = bindingOf(intactSolid[0].bg0, SCULPTED_BINDINGS.CRASH_GRID_TEX)
    assert.equal(intactCrashTex.texture.label, 'sculpted-crash-fallback-1x1x1', 'intact draw binds shared 1x1x1 fallback 3D texture')
    assert.equal(bindingOf(intactSolid[0].bg0, SCULPTED_BINDINGS.PREV_CRASH_GRID_TEX), intactCrashTex)

    // Damaged cars on MODEL_A + MODEL_B each draw with `instanceCount === 1` and distinct per-car 3D `crashGrid` textures!
    assert.equal(damagedSolid.every((d) => d.instanceCount === 1), true, 'damaged cars use per-car draws')
    const damagedCrashViews = new Set(damagedSolid.map((d) => bindingOf(d.bg0, SCULPTED_BINDINGS.CRASH_GRID_TEX)))
    assert.equal(damagedCrashViews.size, 3, '3 damaged cars across 2 models bind 3 distinct 3D crashGrid views')
    for (const v of damagedCrashViews) {
      assert.notEqual(v, intactCrashTex, 'damaged car must never bind fallback 1x1x1 texture')
      assert.equal(v.texture.dimension, '3d')
      assert.equal(v.texture.format, 'rgba16float')
      assert.ok(v.texture.width > 1)
    }
    // m1: First sight of already-dented cars has no prior-frame TAA history -> prevCrashGrid === crashGrid (no false smear)!
    for (const d of damagedSolid) {
      assert.equal(
        bindingOf(d.bg0, SCULPTED_BINDINGS.PREV_CRASH_GRID_TEX),
        bindingOf(d.bg0, SCULPTED_BINDINGS.CRASH_GRID_TEX),
        'first sight of already-dented car binds prevCrashGrid === crashGrid (no false TAA dent velocity)',
      )
    }

    // Glass & aux passes ALSO route damaged cars through damaged pipelines with per-car crashGrid views!
    assert.ok(f1.glassDraws.some((d) => d.pipe === 'sculpted-car-glass0' && d.instanceCount === 3))
    const damagedGlass = f1.glassDraws.filter((d) => d.pipe === 'sculpted-car-glassDamaged0')
    assert.equal(new Set(damagedGlass.map((d) => bindingOf(d.bg0, SCULPTED_BINDINGS.CRASH_GRID_TEX))).size, 3)
    assert.ok(f1.auxDraws.some((d) => d.pipe === 'sculpted-car-aux' && d.instanceCount === 3))
    const damagedAux = f1.auxDraws.filter((d) => d.pipe === 'sculpted-car-auxDamaged')
    assert.equal(new Set(damagedAux.map((d) => bindingOf(d.bg0, SCULPTED_BINDINGS.CRASH_GRID_TEX))).size, 3)

    // Shadow pass splits intact (`sculpted-car-shadow` with fallback) vs damaged (`sculpted-car-shadowDamaged` with per-car crashGrid)!
    const intactShadow = f1.shadowDraws.filter((d) => d.pipe === 'sculpted-car-shadow')
    const damagedShadow = f1.shadowDraws.filter((d) => d.pipe === 'sculpted-car-shadowDamaged')
    assert.equal(intactShadow.length, 3, '3 intact shadow casters on sculpted-car-shadow')
    assert.equal(damagedShadow.length, 3, '3 damaged shadow casters on sculpted-car-shadowDamaged')
    assert.equal(bindingOf(intactShadow[0].bg1, SCULPTED_BINDINGS.SHADOW_CRASH_GRID_TEX), intactCrashTex)
    const shadowDmgViews = new Set(damagedShadow.map((d) => bindingOf(d.bg1, SCULPTED_BINDINGS.SHADOW_CRASH_GRID_TEX)))
    assert.equal(shadowDmgViews.size, 3, '3 damaged shadow casters bind 3 distinct per-car crashGrid 3D views')
    for (const v of shadowDmgViews) assert.ok(damagedCrashViews.has(v), 'shadow pass binds exact same per-car crashGrid view as color pass')

    // Verify uploaded SculptedCrashMeta storage buffer on MODEL_A:
    // 3 intact [hasDamage=0] followed by 2 first-sight damaged [hasDamage=1, prevDiffers=0].
    const metaA = mock.bufferUploads.get(`sculpted-crash-meta-${MODEL_A}`)
    assert.ok(metaA && metaA.length === 5 * SCULPTED_CRASH_META_WORDS)
    for (let i = 0; i < 3; i++) {
      assert.equal(metaA[i * SCULPTED_CRASH_META_WORDS + SCULPTED_CRASH_META_LAYOUT.FLAGS_OFFSET], 0, `intact instance ${i} hasDamage=0`)
    }
    for (let i = 3; i < 5; i++) {
      const base = i * SCULPTED_CRASH_META_WORDS
      assert.equal(metaA[base + SCULPTED_CRASH_META_LAYOUT.FLAGS_OFFSET], 1, `damaged instance ${i} hasDamage=1`)
      assert.equal(metaA[base + SCULPTED_CRASH_META_LAYOUT.FLAGS_OFFSET + 2], 0, `first-sight damaged instance ${i} prevDiffers=0`)
      assert.ok(metaA[base + 3] > 0, 'positive crashScale')
      assert.ok(metaA[base + 4] > 1, 'valid crashDims.x > 1')
    }
    const car101ViewF1 = bindingOf(damagedSolid.find((d) => d.firstInstance === 3).bg0, SCULPTED_BINDINGS.CRASH_GRID_TEX)
    assert.ok(car101ViewF1)

    // Frame 2 (velocity ON): intact car 2 (seen in Frame 1 -> valid TAA history!) takes its FIRST impact!
    // Ordering on MODEL_A becomes: intact [car 1 (inst 0), car 3 (inst 1)], damaged [car 101 (inst 2), car 2 (inst 3), car 102 (inst 4)].
    const stDmgCar2 = recordTestImpact(dents, 2, [48, 14, 21], [47, 5, 11], [1, 0, 0], 90, 50000)
    carsA[2].hide[0].deform = stDmgCar2
    const f2 = runFrame(true, false)
    assert.ok(f2.solidDraws.some((d) => d.pipe === 'sculpted-car-solid1' && d.instanceCount === 2))
    assert.ok(f2.solidDraws.some((d) => d.pipe === 'sculpted-car-solidDamaged1' && d.instanceCount === 1))
    assert.ok(f2.glassDraws.some((d) => d.pipe === 'sculpted-car-glass1' && d.instanceCount === 2))
    assert.ok(f2.glassDraws.some((d) => d.pipe === 'sculpted-car-glassDamaged1' && d.instanceCount === 1))
    const metaA2 = mock.bufferUploads.get(`sculpted-crash-meta-${MODEL_A}`)
    assert.equal(metaA2[2 * SCULPTED_CRASH_META_WORDS + SCULPTED_CRASH_META_LAYOUT.FLAGS_OFFSET + 2], 0, 'steady car 101 prevDiffers=0')
    assert.equal(metaA2[3 * SCULPTED_CRASH_META_WORDS + SCULPTED_CRASH_META_LAYOUT.FLAGS_OFFSET + 2], 1, 'newly-impacted car 2 with prior-frame history sets prevDiffers=1')
    const car2DrawF2 = f2.solidDraws.find((d) => d.pipe === 'sculpted-car-solidDamaged1' && d.firstInstance === 3)
    assert.ok(car2DrawF2)
    assert.equal(
      bindingOf(car2DrawF2.bg0, SCULPTED_BINDINGS.PREV_CRASH_GRID_TEX),
      intactCrashTex,
      'newly-impacted car 2 binds 1x1x1 fallback as prevCrashGrid through castShadows -> prepare',
    )

    // Frame 3 (steady): car 2's prevDiffers -> 0 and prevCrashGrid -> crashGrid.
    runFrame(true, false)
    const metaA3 = mock.bufferUploads.get(`sculpted-crash-meta-${MODEL_A}`)
    assert.equal(metaA3[3 * SCULPTED_CRASH_META_WORDS + SCULPTED_CRASH_META_LAYOUT.FLAGS_OFFSET + 2], 0, 'steady frame car 2 prevDiffers=0')

    // Frame 4 (steady): ZERO new bind groups created for either intact OR damaged cars!
    const bgCountBeforeSteady = mock.bindGroups.length
    runFrame(true, false)
    assert.equal(mock.bindGroups.length, bgCountBeforeSteady, 'steady-state intact & damaged draws incur ZERO bind-group churn')

    // Advance past rebuildGap (4 frames) and hit car 2 on a `cameraCut: true` frame -> prevDiffers suppressed to 0!
    runFrame(true, false) // Frame 5
    runFrame(true, false) // Frame 6 (6 - 2 >= 4)
    recordTestImpact(dents, 2, [48, 14, 21], [2, 5, 10], [-1, 0, 0], 86, 46000)
    const f7Cut = runFrame(true, true) // Frame 7 with cameraCut=true
    const metaA7 = mock.bufferUploads.get(`sculpted-crash-meta-${MODEL_A}`)
    assert.equal(metaA7[3 * SCULPTED_CRASH_META_WORDS + SCULPTED_CRASH_META_LAYOUT.FLAGS_OFFSET + 2], 0, 'cameraCut suppresses prevDiffers to 0 on rebuild')
    const car2DrawCut = f7Cut.solidDraws.find((d) => d.pipe === 'sculpted-car-solidDamaged1' && d.firstInstance === 3)
    assert.equal(
      bindingOf(car2DrawCut.bg0, SCULPTED_BINDINGS.PREV_CRASH_GRID_TEX),
      bindingOf(car2DrawCut.bg0, SCULPTED_BINDINGS.CRASH_GRID_TEX),
      'cameraCut binds prevCrashGrid === crashGrid',
    )

    // Normal rebuild on car 101 (no cameraCut, past rebuildGap since Frame 1) -> prevDiffers=1 & prevCrashGrid === old 3D texture!
    recordTestImpact(dents, 101, [48, 14, 21], [46, 6, 4], [0.9, 0, -0.4], 88, 48000)
    const f8Rebuild = runFrame(true, false) // Frame 8
    const metaA8 = mock.bufferUploads.get(`sculpted-crash-meta-${MODEL_A}`)
    assert.equal(metaA8[2 * SCULPTED_CRASH_META_WORDS + SCULPTED_CRASH_META_LAYOUT.FLAGS_OFFSET + 2], 1, 'rebuild frame with prior history sets prevDiffers=1')
    const car101DrawF8 = f8Rebuild.solidDraws.find((d) => d.pipe === 'sculpted-car-solidDamaged1' && d.firstInstance === 2)
    assert.ok(car101DrawF8)
    const car101ViewF8 = bindingOf(car101DrawF8.bg0, SCULPTED_BINDINGS.CRASH_GRID_TEX)
    assert.notEqual(car101ViewF8, car101ViewF1, 'car 101 rebuild allocated updated 3D texture')
    assert.equal(
      bindingOf(car101DrawF8.bg0, SCULPTED_BINDINGS.PREV_CRASH_GRID_TEX),
      car101ViewF1,
      'rebuild frame binds superseded prior 3D texture as prevCrashGrid for TAA velocity',
    )

    // Repair car 101 -> rejoins intact instanced batch (`instanceCount === 3`) and both its 3D GPU textures are destroyed!
    dents.repairVehicle(101)
    const f9 = runFrame(false, false)
    await mock.flushWork()
    assert.equal(car101ViewF1.texture.destroyCount, 1, 'car 101 previous 3D texture destroyed')
    assert.equal(car101ViewF8.texture.destroyCount, 1, 'repaired car 101 active 3D texture destroyed immediately')
    const intactAfterRepair = f9.solidDraws.filter((d) => d.pipe === 'sculpted-car-solid0')
    assert.equal(intactAfterRepair.every((d) => d.instanceCount === 3), true, 'repaired car 101 rejoins 3-car intact instanced batch')

    // Unload street -> every sculpted crash texture & fallback texture destroyed cleanly (0 leaks)!
    street.unload()
    await mock.flushWork()
    const leakedCrashTextures = [...mock.liveTextures].filter((t) => t.label.startsWith('sculpted-crash-'))
    assert.equal(leakedCrashTextures.length, 0, 'ZERO leaked sculpted crash-grid GPU textures after street.unload()')
  } finally {
    globalThis.fetch = origFetch
  }
  ok('intact vs damaged partitioning, per-car color/velocity/glass/aux/shadow crashGrid binding, TAA history guard, 0 late compiles & 0 leaks')
}

// ── 5. Optional `--gpu` real Dawn WebGPU 22-pipeline creation, W1.3b prevCrashGrid probe & damaged-car draw validation ──
if (runGpu) {
  const { start } = await import('./kit.mjs')
  const { url, page: open, check, finish } = await start()
  try {
    const page = await open()
    const harnessUrl = `${url}/vehicle-damage-bridge-gpu.html`
    const syntheticGlb = Buffer.from(buildMinimalSculptedGlb())
    await page.route(harnessUrl, (route) => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
      body: '<!doctype html><title>Vehicle Damage Bridge GPU Check</title>',
    }))
    await page.route('**/sculpted/test_gpu_bridge/*.glb', (route) => route.fulfill({
      contentType: 'model/gltf-binary',
      headers: { 'Cross-Origin-Resource-Policy': 'same-origin' },
      body: syntheticGlb,
    }))
    await page.goto(harnessUrl)

    const gpuResult = await page.evaluate(async () => {
      const [
        { openGpu, DEPTH },
        { createHuskGpu },
        { createHuskStreet },
        { createSculptedCarRuntime },
        { registerSculptedCar, VALOR_DUELIST_MANIFEST },
        { composeSculptedCarShaders },
        { VEHICLE_DAMAGE_WGSL },
        { VehicleDeformation },
        { useFineCore },
        { sculptedCrashRestBox },
        { LIT_WORDS },
        { GLOBALS_BYTES, VELOCITY_FORMAT, VIS_NORMAL_FORMAT },
        { LIGHTS_BYTES },
        { TUBE_LIGHTS_BYTES },
        { WORKBENCH_KNOBS_BYTES },
      ] = await Promise.all([
        import('/probe/gpu.ts'),
        import('/page/husk-view.ts'),
        import('/page/husk-street.ts'),
        import('/page/sculpted-car-runtime.ts'),
        import('/page/sculpted-car-manifest.ts'),
        import('/page/vehicle-pbr-compose.ts'),
        import('/page/vehicle-damage-wgsl.ts'),
        import('/page/crash-field.ts'),
        import('/page/fine-core.ts'),
        import('/page/vehicle-damage-map.ts'),
        import('/page/oracle-glb.ts'),
        import('/page/march.ts'),
        import('/page/lights.ts'),
        import('/page/tube-lights.ts'),
        import('/page/workbench-knobs.ts'),
      ])

      const wasmResp = await fetch('/page/core.wasm')
      if (!wasmResp.ok) throw new Error(`HTTP ${wasmResp.status} fetching /page/core.wasm`)
      const core = (await WebAssembly.instantiate(await wasmResp.arrayBuffer(), {})).instance.exports
      core.fine_cells(1)
      useFineCore(core)

      const { device } = await openGpu()
      device.pushErrorScope('validation')
      const cleanup = []
      try {
        // 5a. Warm ALL 22 intact + damaged + dither + shadow pipelines on real Dawn WebGPU.
        const gpu = createHuskGpu(device)
        const uniform = device.createBuffer({ label: 'u', size: LIT_WORDS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
        cleanup.push(() => uniform.destroy(), () => gpu.destroyShadow())
        const rt = createSculptedCarRuntime(device, gpu, uniform, ['valor_duelist'])
        if (!rt) throw new Error('createSculptedCarRuntime returned null')
        await rt.warm('rgba16float', true, true)
        rt.unload()
        const rtStatsAfter = rt.damageBridgeStats()

        // 5b. Validate W1.3b-shaped shader overriding `vehicleDamagePrevPosition` inside `VEHICLE_DAMAGE_WGSL`
        //     (sampling `prevCrashGrid` + `sculptedCrashMeta` in COLOR only) compiles cleanly on Dawn for both COLOR & SHADOW!
        const w13bProbe = composeSculptedCarShaders({
          damage: VEHICLE_DAMAGE_WGSL + `
fn vehicleDamagePrevPosition(
  p: vec3f,
  ids: vec4u,
  car: u32,
  bodyPose: mat4x4f,
  bonePose: mat4x4f,
  tireDamage: vec4f,
  currentPos: vec3f,
) -> vec3f {
  let meta = sculptedCrashMeta[car];
  let invDims = 1.0 / max(meta.prevDimsTexel.xyz, vec3f(1.0));
  let uv = clamp((meta.crashOriginScale.xyz + p * meta.crashOriginScale.w) / max(meta.prevDimsTexel.w, 1.0) * invDims, vec3f(0.0), vec3f(1.0));
  let disp = textureSampleLevel(prevCrashGrid, crashSampler, uv, 0.0).xyz / max(meta.crashOriginScale.w, 1.0);
  return p + disp;
}
`,
        })
        const probeColorMod = device.createShaderModule({ label: 'w13b-prev-color-probe', code: w13bProbe.color })
        const probeShadowMod = device.createShaderModule({ label: 'w13b-prev-shadow-probe', code: w13bProbe.shadow })
        const [colorInfo, shadowInfo] = await Promise.all([
          probeColorMod.getCompilationInfo(),
          probeShadowMod.getCompilationInfo(),
        ])
        const probeErrors = [...colorInfo.messages, ...shadowInfo.messages].filter((m) => m.type === 'error')
        if (probeErrors.length) {
          throw new Error(`W1.3b prevCrashGrid probe failed: ${probeErrors.map((e) => e.message).join(' | ')}`)
        }

        // 5c. Execute real Dawn offscreen shadow + color/velocity/glass + aux render passes drawing BOTH
        //     an intact sculpted car AND a real `core.wasm`-damaged sculpted car with its 3D `rgba16float` crashGrid!
        const MODEL_GPU = 'test_gpu_bridge'
        registerSculptedCar({
          ...VALOR_DUELIST_MANIFEST,
          id: MODEL_GPU,
          assets: {
            near: { urls: [`/sculpted/${MODEL_GPU}/near.glb`] },
            traffic: { urls: [`/sculpted/${MODEL_GPU}/traffic.glb`] },
          },
        })
        const street = createHuskStreet(device, [MODEL_GPU], {
          indirect: false,
          warmShadows: true,
          warmVelocity: true,
          sculptedCars: [MODEL_GPU],
        })
        cleanup.push(() => street.unload())
        await street.warm('rgba16float')
        await street.loadModel(MODEL_GPU, ['unused.bin'])

        const dents = new VehicleDeformation()
        const rest = sculptedCrashRestBox([48, 14, 21])
        const dmgState = dents.recordImpact(
          777,
          { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1 / rest.per, born: { com: [0, 0, 0], size: rest.size }, front: 0 },
          [47, 5, 10],
          [1, 0, 0],
          95,
          52000,
        )
        if (!dmgState || dmgState.impactCount <= 0) throw new Error('failed to record Dawn test impact')

        const makePose = (key, x, deform) => ({
          key,
          pos: [x, 10, 0],
          rot: [0, 0, 0, 1],
          off: [24, 0, 10.5],
          size: [48, 14, 21],
          hide: [{ deform, meshDrawn: false }],
          lamps: [0, 0, 1, 1],
        })
        const cars = [makePose(1, 40, undefined), makePose(777, 55, dmgState)]
        const cam = { eye: [0, 16, 0], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.5 }

        const makeUniformBuf = (label, size) => {
          const b = device.createBuffer({ label, size: Math.max(256, size), usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
          cleanup.push(() => b.destroy())
          return b
        }
        const globalsBuf = makeUniformBuf('gpu-globals', GLOBALS_BYTES)
        const lightsBuf = makeUniformBuf('gpu-lights', LIGHTS_BYTES)
        const tubeBuf = makeUniformBuf('gpu-tubes', TUBE_LIGHTS_BYTES)
        const knobsBuf = makeUniformBuf('gpu-knobs', WORKBENCH_KNOBS_BYTES)
        const shadowUniBuf = makeUniformBuf('gpu-shadow-u', 1024)

        const sunMapTex = device.createTexture({
          label: 'gpu-sunmap',
          size: [1, 1, 2],
          format: 'r32float',
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        })
        const colorTex = device.createTexture({
          label: 'gpu-color',
          size: [64, 64, 1],
          format: 'rgba16float',
          usage: GPUTextureUsage.RENDER_ATTACHMENT,
        })
        const velTex = device.createTexture({
          label: 'gpu-vel',
          size: [64, 64, 1],
          format: VELOCITY_FORMAT,
          usage: GPUTextureUsage.RENDER_ATTACHMENT,
        })
        const auxTex = device.createTexture({
          label: 'gpu-aux',
          size: [64, 64, 1],
          format: VIS_NORMAL_FORMAT,
          usage: GPUTextureUsage.RENDER_ATTACHMENT,
        })
        const depthTex = device.createTexture({
          label: 'gpu-depth',
          size: [64, 64, 1],
          format: DEPTH,
          usage: GPUTextureUsage.RENDER_ATTACHMENT,
        })
        const shadowDepthTex = device.createTexture({
          label: 'gpu-shadow-depth',
          size: [64, 64, 1],
          format: 'depth32float',
          usage: GPUTextureUsage.RENDER_ATTACHMENT,
        })
        cleanup.push(
          () => sunMapTex.destroy(),
          () => colorTex.destroy(),
          () => velTex.destroy(),
          () => auxTex.destroy(),
          () => depthTex.destroy(),
          () => shadowDepthTex.destroy(),
        )
        const sunMapView = sunMapTex.createView({ dimension: '2d-array' })

        street.collectAll((id, out) => {
          if (id === MODEL_GPU) for (const c of cars) out.push(c)
          return out
        }, cam, 64, 64)
        const castOk = street.castShadows({
          uniformBuffer: shadowUniBuf,
          stats: () => ({ sunDir: [0.3, 0.85, 0.42], snappedOrigins: [cam.eye, cam.eye], cascadeRadii: [6000, 12000], cascade0Alone: 6000 }),
        })
        const prepOk = street.prepare({
          width: 64, height: 64, format: 'rgba16float',
          view: cam, prevView: cam, prevAspect: 1,
          ndcJitter: [0, 0], temporal: true, writeVelocity: true, cameraCut: false,
          sun: [0.3, 0.85, 0.42, 1], sunColour: [1, 0.95, 0.9, 1], ambient: [0.2, 0.25, 0.3, 1],
          tubeLights: tubeBuf, knobs: knobsBuf,
          world: { globals: globalsBuf, sunMap: sunMapView, localLights: lightsBuf },
          rain: 0,
        })
        const stats = street.stats()

        const enc = device.createCommandEncoder({ label: 'vehicle-damage-bridge-gpu-frame' })
        const shadowPass = enc.beginRenderPass({
          colorAttachments: [],
          depthStencilAttachment: { view: shadowDepthTex.createView(), depthLoadOp: 'clear', depthClearValue: 1.0, depthStoreOp: 'store' },
        })
        const shadowDraws = street.recordShadow(shadowPass, 0)
        shadowPass.end()

        const colorPass = enc.beginRenderPass({
          colorAttachments: [
            { view: colorTex.createView(), loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 1 }, storeOp: 'store' },
            { view: velTex.createView(), loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: 'store' },
          ],
          depthStencilAttachment: { view: depthTex.createView(), depthLoadOp: 'clear', depthClearValue: 0.0, depthStoreOp: 'store' },
        })
        street.record(colorPass)
        street.recordGlass(colorPass)
        colorPass.end()

        const auxPass = enc.beginRenderPass({
          colorAttachments: [
            { view: auxTex.createView(), loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: 'store' },
          ],
          depthStencilAttachment: { view: depthTex.createView(), depthLoadOp: 'load', depthStoreOp: 'store' },
        })
        street.recordAux(auxPass)
        auxPass.end()

        device.queue.submit([enc.finish()])
        await device.queue.onSubmittedWorkDone()

        street.unload()
        const err = await device.popErrorScope()
        return {
          ok: !err,
          error: err?.message ?? null,
          rtStatsAfter,
          castOk,
          prepOk,
          shadowDraws,
          stats,
        }
      } finally {
        for (const fn of cleanup.reverse()) {
          try { fn() } catch { /* ignore double cleanup */ }
        }
        device.destroy()
      }
    })
    check(gpuResult.ok, gpuResult.error ?? 'all 22 pipelines + W1.3b prevCrashGrid probe + real Dawn intact & damaged color/velocity/glass/aux/shadow draws passed with 0 validation errors')
    check(gpuResult.castOk && gpuResult.prepOk && gpuResult.shadowDraws >= 2, `real Dawn castShadows (${gpuResult.shadowDraws} draws) & prepare succeeded`)
    check(gpuResult.stats.damagedCars === 1 && gpuResult.stats.damagedDraws > 0, `real Dawn drew 1 damaged car (${gpuResult.stats.damagedDraws} damaged draws, ${gpuResult.stats.draws} total draws)`)
    check(
      gpuResult.rtStatsAfter.destroyed && gpuResult.rtStatsAfter.createdTextures === gpuResult.rtStatsAfter.destroyedTextures,
      'GPU damage bridge destroyed fallback texture cleanly with 0 leaks',
    )
  } finally {
    await finish('vehicle-damage-bridge-gpu')
  }
}

console.log('vehicle-damage-bridge ok')
