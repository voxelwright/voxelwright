// Offscreen WebGPU parity, broken-case detection, scoped-edit verification, and paired warm timing
// for Voxelwright's shader language compiler (#1527).
//
// Compiles body-coat.vxshader and wet-surface.vxshader offline via engine/shader/, executes generated
// WGSL alongside the verbatim HUSK_PBR_WGSL functions from engine/page/husk-materials.ts on the same
// WebGPU adapter and input buffers, reads back actual GPU outputs, proves a deliberate defect fails
// the check, and compares warm execution cost in alternating paired rounds (compile time separated).
//
// Run with: node engine/test/shader-gpu-parity.mjs

import { vehicleFunctions } from '../shader/vehicle/build.mjs'
import { VEHICLE_FINISHES } from '../page/vehicle-finishes.ts'
import { start } from './kit.mjs'
import { available as webkitAvailable, open as openWebKit } from './webkit.mjs'
import { compileShader, emitComputeHarness, formatDiagnostic, packInputs, packParams, unpackOutputs } from '../shader/index.ts'
import { loadExampleShader } from '../shader/examples/index.ts'
import { WGSL_VALIDATION_PROBES } from '../shader/examples/regressions.ts'
import { HUSK_PBR_WGSL } from '../page/husk-materials.ts'

if (vehicleFunctions !== VEHICLE_FINISHES.trim()) throw new Error('Rebuild vehicle finishes with node engine/shader/vehicle/build.mjs')
const finishProbe = /* wgsl */ `
${HUSK_PBR_WGSL}
@group(0) @binding(0) var<uniform> params: vec4f;
@group(0) @binding(1) var<storage,read> coords: array<vec2f>;
@group(0) @binding(2) var<storage,read_write> values: array<vec4f>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let uv = coords[id.x];
  if (params.w > 1.0) {
    values[id.x] = vec4f(fritCoverage(uv,.35,.24),fritCoverage(uv,0.0,.2),
                        flakeSun(uv,params.x,.80,1.0),beadRim(rainSlope(uv,params.x,0.0,1.0)));
    return;
  }
  if (params.w > 0.0) {
    values[id.x] = vec4f(length(rainSlope(uv,params.x,0.0,1.0)), length(rainSlope(uv,params.x,1.0,1.0)),
                         lampReturn(uv,vec2f(0),params.x), lampReturn(uv,vec2f(.42,-.1),params.x));
    return;
  }
  values[id.x] = vec4f(lacquerSlope(uv,params.x), flakeSun(uv,params.x,params.y,params.z),
                       flakeSun(uv,1.0,params.y,params.z));
}`

// 1. Compile all shaders offline before touching WebGPU (zero per-frame compilation).
const bodyCoatSrc = loadExampleShader('bodyCoat')
const bodyCoatT0 = performance.now()
const bodyCoat = compileShader(bodyCoatSrc)
const compilerMs = performance.now() - bodyCoatT0
if (!bodyCoat.ok) {
  throw new Error(`body-coat.vxshader failed to compile:\n${bodyCoat.diagnostics.map((d) => formatDiagnostic(bodyCoatSrc, d)).join('\n')}`)
}

const wetSurfaceSrc = loadExampleShader('wetSurface')
const wetSurface = compileShader(wetSurfaceSrc)
if (!wetSurface.ok) {
  throw new Error(`wet-surface.vxshader failed to compile:\n${wetSurface.diagnostics.map((d) => formatDiagnostic(wetSurfaceSrc, d)).join('\n')}`)
}

// Scoped edit: warm bronze grazing shift inside `view_flop` only.
const scopedEditSrc = bodyCoatSrc.replace(
  'let grazing_color: color = albedo * flop_color',
  'let grazing_color: color = albedo * (flop_color * color(1.15, 0.95, 0.80))',
)
const scopedEdit = compileShader(scopedEditSrc)
if (!scopedEdit.ok) {
  throw new Error(`scoped edit failed to compile:\n${scopedEdit.diagnostics.map((d) => formatDiagnostic(scopedEditSrc, d)).join('\n')}`)
}

// Deliberate defect: drops the `paint_mask > 0.5` guard in `paint_tint` (bleeds tint onto trim/glass).
const brokenSrc = bodyCoatSrc.replace(
  'layer paint_tint when (tint_weight > 0.001 && paint_mask > 0.5) {',
  'layer paint_tint when (tint_weight > 0.001) {\n    // DELIBERATE BUG: missing paint_mask guard',
).replace(
  'let blend: unit = saturate(tint_weight) * smoothstep(0.5, 0.65, paint_mask)',
  'let blend: unit = saturate(tint_weight)',
)
const broken = compileShader(brokenSrc)
if (!broken.ok) {
  throw new Error(`broken control shader failed to compile:\n${broken.diagnostics.map((d) => formatDiagnostic(brokenSrc, d)).join('\n')}`)
}

const genBodyHarnessWgsl = emitComputeHarness(bodyCoat.ir)
const scopedEditHarnessWgsl = emitComputeHarness(scopedEdit.ir)
const brokenHarnessWgsl = emitComputeHarness(broken.ir)
const wetHarnessWgsl = emitComputeHarness(wetSurface.ir)

// Compile all WGSL grammar/namespace validation probes for real WebGPU shader-module checking.
const wgslProbes = WGSL_VALIDATION_PROBES.map((p) => {
  const r = compileShader(p.source)
  if (!r.ok) {
    throw new Error(`WGSL probe '${p.id}' failed compiler:\n${r.diagnostics.map((d) => formatDiagnostic(p.source, d, p.id)).join('\n')}`)
  }
  return { id: p.id, wgsl: emitComputeHarness(r.ir) }
})

// Reference compute harness importing verbatim HUSK_PBR_WGSL from engine/page/husk-materials.ts.
// Shares the exact same struct layout as BodyCoatIn / BodyCoatParams / BodyCoatOut.
const refBodyHarnessWgsl = `
${HUSK_PBR_WGSL}

struct BodyCoatIn {
  albedo: vec3f,
  paint_mask: f32,
  ndotv: f32,
  metallic: f32,
}

struct BodyCoatParams {
  tint_color: vec3f,
  tint_weight: f32,
  ref_luminance: f32,
  flake_gain: f32,
  flop_color: vec3f,
  flop_power: f32,
  flop_strength: f32,
}

struct BodyCoatOut {
  albedo: vec3f,
}

@group(0) @binding(0) var<uniform> u_params: BodyCoatParams;
@group(0) @binding(1) var<storage, read> buf_in: array<BodyCoatIn>;
@group(0) @binding(2) var<storage, read_write> buf_out: array<BodyCoatOut>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  if (idx >= arrayLength(&buf_in)) { return; }
  let s = buf_in[idx];
  let tint = vec4f(u_params.tint_color, u_params.tint_weight);
  let tinted = huskApplyPaintTint(s.albedo, s.paint_mask, tint, u_params.ref_luminance);
  let flopped = huskMetallicFlop(tinted, s.ndotv, s.metallic, s.paint_mask, u_params.flake_gain);
  buf_out[idx] = BodyCoatOut(flopped);
}
`

// 2. Build deterministic controlled input grids.
const bodyRows = []
const albedos = [
  [0.0, 0.0, 0.0],
  [0.005, 0.006, 0.008],
  [0.03, 0.05, 0.12],
  [0.35, 0.35, 0.35],
  [0.42, 0.28, 0.18],
  [0.95, 0.94, 0.92],
]
const paintMasks = [0.0, 0.25, 0.499, 0.5, 0.501, 0.575, 0.65, 1.0]
const ndotvs = [0.0, 0.05, 0.25, 0.5, 0.85, 1.0]
const metallics = [0.0, 0.35, 0.65, 1.0]

for (const albedo of albedos) {
  for (const paint_mask of paintMasks) {
    for (const ndotv of ndotvs) {
      for (const metallic of metallics) {
        bodyRows.push({ albedo, paint_mask, ndotv, metallic })
      }
    }
  }
}

const paramProfiles = [
  { name: 'metallic-red-full', params: { tint_color: [0.82, 0.14, 0.09], tint_weight: 1.0, ref_luminance: 0.35, flake_gain: 0.75 } },
  { name: 'tint-only-solid', params: { tint_color: [0.10, 0.32, 0.85], tint_weight: 0.85, ref_luminance: 0.18, flake_gain: 0.0 } },
  { name: 'flop-only-no-tint', params: { tint_color: [0.90, 0.90, 0.10], tint_weight: 0.0, ref_luminance: 0.35, flake_gain: 0.90 } },
  { name: 'tiny-weight-noop', params: { tint_color: [0.08, 0.55, 0.25], tint_weight: 0.001, ref_luminance: 0.0, flake_gain: 0.0 } },
  { name: 'dark-fallback-ref', params: { tint_color: [0.015, 0.018, 0.022], tint_weight: 1.0, ref_luminance: 0.0005, flake_gain: 0.55 } },
]

const wetRows = []
for (const albedo of [[0.10, 0.10, 0.11], [0.85, 0.78, 0.20]]) {
  for (const roughness of [0.75, 0.90]) {
    for (const wet_mask of [0.0, 0.05, 0.25, 0.65, 1.0]) {
      for (const marking_mask of [0.0, 0.42, 0.5, 1.0]) {
        for (const ndotv of [0.05, 0.5, 1.0]) {
          wetRows.push({ albedo, roughness, wet_mask, marking_mask, ndotv })
        }
      }
    }
  }
}

const bodyInBytes = Array.from(new Uint8Array(packInputs(bodyCoat.ir, bodyRows)))
const profileParamBytes = paramProfiles.map((p) => ({
  name: p.name,
  bytes: Array.from(new Uint8Array(packParams(bodyCoat.ir, p.params))),
}))
const wetInBytes = Array.from(new Uint8Array(packInputs(wetSurface.ir, wetRows)))
const wetParamBytes = Array.from(new Uint8Array(packParams(wetSurface.ir)))
const customFlopParams = {
  tint_color: [0.16, 0.44, 0.78],
  tint_weight: 0.9,
  ref_luminance: 0.30,
  flake_gain: 0.85,
  flop_color: [0.28, 0.62, 0.84],
  flop_power: 2.4,
  flop_strength: 0.85,
}
const customFlopParamBytes = Array.from(new Uint8Array(packParams(bodyCoat.ir, customFlopParams)))

const { url, page: open, check, finish } = await start()

try {
  const page = await open()
  const harnessUrl = `${url}/shader-gpu-parity-harness.html`
  await page.route(harnessUrl, (route) => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
    body: '<!doctype html><title>Voxelwright Shader Language WebGPU Parity</title>',
  }))
  await page.goto(harnessUrl)

  const gpuReport = await page.evaluate(async (payload) => {
    if (!navigator.gpu) return { ok: false, reason: 'navigator.gpu unavailable' }
    const adapter = await navigator.gpu.requestAdapter()
    if (!adapter) return { ok: false, reason: 'no WebGPU adapter' }

    const info = adapter.info ?? {}
    const isFallback = Boolean(adapter.isFallbackAdapter ?? info.isFallbackAdapter ?? false)
    const hasTimestamp = adapter.features.has('timestamp-query')
    const device = await adapter.requestDevice({
      requiredFeatures: hasTimestamp ? ['timestamp-query'] : [],
    })

    const compileCompute = async (label, code) => {
      const t0 = performance.now()
      const mod = device.createShaderModule({ label, code })
      const cinfo = await mod.getCompilationInfo()
      const errors = cinfo.messages.filter((m) => m.type === 'error')
      if (errors.length) {
        throw new Error(`WGSL compile error in ${label}:\n${errors.map((e) => `${e.lineNum}:${e.linePos} ${e.message}`).join('\n')}`)
      }
      const pipeline = await device.createComputePipelineAsync({
        label,
        layout: 'auto',
        compute: { module: mod, entryPoint: 'main' },
      })
      const ms = performance.now() - t0
      return { pipeline, ms }
    }

    // Separate cold compile times for generated vs original WGSL.
    const genCompiled = await compileCompute('gen-body-coat', payload.genBodyHarnessWgsl)
    const refCompiled = await compileCompute('ref-body-coat', payload.refBodyHarnessWgsl)
    const scopedCompiled = await compileCompute('scoped-edit-body-coat', payload.scopedEditHarnessWgsl)
    const brokenCompiled = await compileCompute('broken-body-coat', payload.brokenHarnessWgsl)
    const wetCompiled = await compileCompute('gen-wet-surface', payload.wetHarnessWgsl)

    // Validate all emitted WGSL grammar/namespace edge probes directly on Dawn/WebGPU.
    const probeResults = []
    for (const pr of payload.wgslProbes) {
      await compileCompute(`probe-${pr.id}`, pr.wgsl)
      probeResults.push(pr.id)
    }

    const runOnce = async (pipeline, paramBytes, inBytes, outByteSize, count) => {
      const uBuf = device.createBuffer({ size: paramBytes.length, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const inBuf = device.createBuffer({ size: inBytes.length, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      const outBuf = device.createBuffer({ size: outByteSize, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
      const readBuf = device.createBuffer({ size: outByteSize, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })

      device.queue.writeBuffer(uBuf, 0, new Uint8Array(paramBytes))
      device.queue.writeBuffer(inBuf, 0, new Uint8Array(inBytes))

      const bg = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: uBuf } },
          { binding: 1, resource: { buffer: inBuf } },
          { binding: 2, resource: { buffer: outBuf } },
        ],
      })

      const enc = device.createCommandEncoder()
      const pass = enc.beginComputePass()
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, bg)
      pass.dispatchWorkgroups(Math.ceil(count / 64))
      pass.end()
      enc.copyBufferToBuffer(outBuf, 0, readBuf, 0, outByteSize)
      device.queue.submit([enc.finish()])

      await readBuf.mapAsync(GPUMapMode.READ)
      const bytes = Array.from(new Uint8Array(readBuf.getMappedRange()))
      readBuf.unmap()

      uBuf.destroy()
      inBuf.destroy()
      outBuf.destroy()
      readBuf.destroy()
      return bytes
    }

    // Run parity profiles
    const profileOutputs = []
    for (const prof of payload.profileParamBytes) {
      const genOut = await runOnce(genCompiled.pipeline, prof.bytes, payload.bodyInBytes, payload.bodyOutByteSize, payload.bodyCount)
      const refOut = await runOnce(refCompiled.pipeline, prof.bytes, payload.bodyInBytes, payload.bodyOutByteSize, payload.bodyCount)
      profileOutputs.push({ name: prof.name, genOut, refOut })
    }

    // Run scoped edit on profile 0 (metallic-red-full) and profile 1 (tint-only-solid)
    const finish = await compileCompute('vehicle-finishes',payload.finishProbe)
    const coords = Float32Array.from({length:8192}, (_,i) => (i%2 ? i>>7 : (i>>1)%64) * .03125)
    const finishRows = (optics = 0) => runOnce(finish.pipeline,new Uint8Array(new Float32Array([.03125,.999,1,optics]).buffer),
      new Uint8Array(coords.buffer),4096*16,4096)
    const samples = await finishRows()
    const repeat = await finishRows()
    const rows = new Float32Array(new Uint8Array(samples).buffer)
    const optics = new Float32Array(new Uint8Array(await finishRows(1)).buffer)
    let beads = 0, trails = 0, shifted = 0
    for (let i = 0; i < optics.length; i += 4) {
      if (optics[i] > 0) beads++
      if (optics[i+1] > 0) trails++
      if (Math.abs(optics[i+2] - optics[i+3]) > .05) shifted++
    }
    const detail = new Float32Array(new Uint8Array(await finishRows(2)).buffer)
    const surface = {
      frit: detail.every((v,i) => i%4 === 0 ? Math.abs(v - Math.PI * .35 ** 2) < 1e-6 : i%4 !== 1 || v === 0),
      focused: detail.every((v,i) => i%4 !== 2 || v < .001),
      rim: detail.every((v,i) => i%4 !== 3 || (optics[i-3] > 0 ? v > 0 && v <= .24 : v === 0)),
      parallax: shifted > 0,
      stretched: beads > 0 && trails > beads,
      deterministic: samples.every((v,i) => v === repeat[i]),
      finite: rows.every(Number.isFinite) && optics.every(Number.isFinite),
      slope: rows.some((v,i) => i%4 < 2 && Math.abs(v) > .001),
      sparkle: rows.some((v,i) => i%4 === 2 && v > .05),
      filtered: rows.every((v,i) => i%4 !== 3 || v === 0),
    }

    const scopedOutMetallic = await runOnce(scopedCompiled.pipeline, payload.profileParamBytes[0].bytes, payload.bodyInBytes, payload.bodyOutByteSize, payload.bodyCount)
    const scopedOutSolid = await runOnce(scopedCompiled.pipeline, payload.profileParamBytes[1].bytes, payload.bodyInBytes, payload.bodyOutByteSize, payload.bodyCount)

    // Run broken control on profile 0
    const brokenOut = await runOnce(brokenCompiled.pipeline, payload.profileParamBytes[0].bytes, payload.bodyInBytes, payload.bodyOutByteSize, payload.bodyCount)

    // Run non-default flop params profile (moves flop_color, flop_power, flop_strength off defaults)
    const customFlopOut = await runOnce(genCompiled.pipeline, payload.customFlopParamBytes, payload.bodyInBytes, payload.bodyOutByteSize, payload.bodyCount)

    // Run wet-surface example
    const wetOut = await runOnce(wetCompiled.pipeline, payload.wetParamBytes, payload.wetInBytes, payload.wetOutByteSize, payload.wetCount)

    // Paired alternating warm benchmark: 262,144 pixels * 8 dispatches = 2,097,152 pixel evaluations per sample.
    const BENCH_PIXELS = 262144
    const DISPATCHES_PER_SAMPLE = 8
    const WARMUP_ROUNDS = 4
    const MEASURED_ROUNDS = 16
    const benchIn = new Float32Array(BENCH_PIXELS * payload.bodyInWords)
    const srcF = new Float32Array(new Uint8Array(payload.bodyInBytes).buffer)
    for (let i = 0; i < BENCH_PIXELS; i++) {
      const srcRow = (i % payload.bodyCount) * payload.bodyInWords
      const dstRow = i * payload.bodyInWords
      for (let w = 0; w < payload.bodyInWords; w++) benchIn[dstRow + w] = srcF[srcRow + w]
    }
    const benchInBuf = device.createBuffer({ size: benchIn.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    const benchOutBuf = device.createBuffer({ size: BENCH_PIXELS * payload.bodyOutBytesPerRow, usage: GPUBufferUsage.STORAGE })
    const benchUBuf = device.createBuffer({ size: payload.profileParamBytes[0].bytes.length, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(benchInBuf, 0, benchIn)
    device.queue.writeBuffer(benchUBuf, 0, new Uint8Array(payload.profileParamBytes[0].bytes))

    const makeBg = (pipe) => device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: benchUBuf } },
        { binding: 1, resource: { buffer: benchInBuf } },
        { binding: 2, resource: { buffer: benchOutBuf } },
      ],
    })
    const genBg = makeBg(genCompiled.pipeline)
    const refBg = makeBg(refCompiled.pipeline)

    const querySet = hasTimestamp ? device.createQuerySet({ type: 'timestamp', count: 2 }) : null
    const queryResolve = hasTimestamp ? device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }) : null
    const queryRead = hasTimestamp ? device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }) : null

    const timeBatch = async (pipe, bg) => {
      const wall0 = performance.now()
      const enc = device.createCommandEncoder()
      const passDesc = querySet
        ? { timestampWrites: { querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } }
        : {}
      const pass = enc.beginComputePass(passDesc)
      pass.setPipeline(pipe)
      pass.setBindGroup(0, bg)
      const groups = Math.ceil(BENCH_PIXELS / 64)
      for (let d = 0; d < DISPATCHES_PER_SAMPLE; d++) {
        pass.dispatchWorkgroups(groups)
      }
      pass.end()
      if (querySet && queryResolve && queryRead) {
        enc.resolveQuerySet(querySet, 0, 2, queryResolve, 0)
        enc.copyBufferToBuffer(queryResolve, 0, queryRead, 0, 16)
      }
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      const wallMs = performance.now() - wall0
      let gpuMs = null
      if (queryRead) {
        await queryRead.mapAsync(GPUMapMode.READ)
        const ts = new BigUint64Array(queryRead.getMappedRange())
        const deltaNs = Number(ts[1] - ts[0])
        queryRead.unmap()
        if (deltaNs >= 0 && Number.isFinite(deltaNs)) gpuMs = deltaNs / 1e6
      }
      return { wallMs, gpuMs }
    }

    for (let i = 0; i < WARMUP_ROUNDS; i++) {
      await timeBatch(genCompiled.pipeline, genBg)
      await timeBatch(refCompiled.pipeline, refBg)
    }

    const genWall = []
    const refWall = []
    const genGpu = []
    const refGpu = []
    for (let r = 0; r < MEASURED_ROUNDS; r++) {
      // Alternate order (AB, BA, AB, BA...) to cancel thermal/clock drift.
      if (r % 2 === 0) {
        const g = await timeBatch(genCompiled.pipeline, genBg)
        const f = await timeBatch(refCompiled.pipeline, refBg)
        genWall.push(g.wallMs); refWall.push(f.wallMs)
        if (g.gpuMs !== null && f.gpuMs !== null) { genGpu.push(g.gpuMs); refGpu.push(f.gpuMs) }
      } else {
        const f = await timeBatch(refCompiled.pipeline, refBg)
        const g = await timeBatch(genCompiled.pipeline, genBg)
        genWall.push(g.wallMs); refWall.push(f.wallMs)
        if (g.gpuMs !== null && f.gpuMs !== null) { genGpu.push(g.gpuMs); refGpu.push(f.gpuMs) }
      }
    }

    benchInBuf.destroy()
    benchOutBuf.destroy()
    benchUBuf.destroy()
    querySet?.destroy()
    queryResolve?.destroy()
    queryRead?.destroy()
    device.destroy()

    return {
      ok: true, surface,
      adapter: {
        vendor: info.vendor || 'unknown',
        architecture: info.architecture || 'unknown',
        device: info.device || '',
        description: info.description || '',
        isFallback,
        hasTimestamp,
      },
      compileMs: {
        genBody: genCompiled.ms,
        refBody: refCompiled.ms,
        scopedEdit: scopedCompiled.ms,
        broken: brokenCompiled.ms,
        wetSurface: wetCompiled.ms,
      },
      profileOutputs,
      scopedOutMetallic,
      scopedOutSolid,
      brokenOut,
      customFlopOut,
      wetOut,
      probeResults,
      bench: {
        pixelsPerDispatch: BENCH_PIXELS,
        dispatchesPerSample: DISPATCHES_PER_SAMPLE,
        evaluationsPerSample: BENCH_PIXELS * DISPATCHES_PER_SAMPLE,
        warmupRounds: WARMUP_ROUNDS,
        measuredRounds: MEASURED_ROUNDS,
        genWall,
        refWall,
        genGpu,
        refGpu,
      },
    }
  }, {
    finishProbe, genBodyHarnessWgsl,
    refBodyHarnessWgsl,
    scopedEditHarnessWgsl,
    brokenHarnessWgsl,
    wetHarnessWgsl,
    bodyInBytes,
    bodyCount: bodyRows.length,
    bodyInWords: bodyCoat.ir.inputLayout.wordSize,
    bodyOutBytesPerRow: bodyCoat.ir.outputLayout.byteSize,
    bodyOutByteSize: bodyRows.length * bodyCoat.ir.outputLayout.byteSize,
    profileParamBytes,
    wetInBytes,
    wetParamBytes,
    customFlopParamBytes,
    wgslProbes,
    wetCount: wetRows.length,
    wetOutByteSize: wetRows.length * wetSurface.ir.outputLayout.byteSize,
  })

  check(gpuReport.ok, `WebGPU adapter initialized${gpuReport.reason ? `: ${gpuReport.reason}` : ''}`)
  if (!gpuReport.ok) throw new Error(`WebGPU unavailable: ${gpuReport.reason}`)

  for (const [name,ok] of Object.entries(gpuReport.surface)) check(ok, `vehicle finishes across 4096 GPU samples: ${name}`)
  const toBuf = (arr) => new Uint8Array(arr).buffer
  const maxRgbDiff = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]))

  const compareOutputs = (genBytes, refBytes) => {
    const gen = unpackOutputs(bodyCoat.ir, toBuf(genBytes), bodyRows.length)
    const ref = unpackOutputs(bodyCoat.ir, toBuf(refBytes), bodyRows.length)
    let maxDiff = 0
    let worstIdx = -1
    let maxUnmaskedDrift = 0
    let maxPaintedChange = 0
    for (let i = 0; i < bodyRows.length; i++) {
      const g = gen[i].albedo
      const r = ref[i].albedo
      const d = maxRgbDiff(g, r)
      if (d > maxDiff) { maxDiff = d; worstIdx = i }
      const src = bodyRows[i].albedo
      if (bodyRows[i].paint_mask < 0.5) {
        const drift = maxRgbDiff(g, src.map(Math.fround))
        if (drift > maxUnmaskedDrift) maxUnmaskedDrift = drift
      }
      if (bodyRows[i].paint_mask === 1.0) {
        const change = maxRgbDiff(g, src)
        if (change > maxPaintedChange) maxPaintedChange = change
      }
    }
    return { maxDiff, worstIdx, maxUnmaskedDrift, maxPaintedChange, gen, ref }
  }

  // 3. Verify GPU parity across all 5 parameter profiles (5,760 pixel evaluations).
  let overallMaxDiff = 0
  let overallUnmaskedDrift = 0
  for (const prof of gpuReport.profileOutputs) {
    const cmp = compareOutputs(prof.genOut, prof.refOut)
    if (cmp.maxDiff > overallMaxDiff) overallMaxDiff = cmp.maxDiff
    if (cmp.maxUnmaskedDrift > overallUnmaskedDrift) overallUnmaskedDrift = cmp.maxUnmaskedDrift
    check(
      cmp.maxDiff <= 1e-5,
      `parity [${prof.name}] maxAbsDiff <= 1e-5 (got ${cmp.maxDiff.toExponential(3)})`,
    )
    check(
      cmp.maxUnmaskedDrift === 0,
      `unmasked pixels unchanged [${prof.name}] (paint_mask < 0.5, drift=${cmp.maxUnmaskedDrift})`,
    )
    if (prof.name === 'metallic-red-full') {
      check(cmp.maxPaintedChange > 0.25, `painted pixels visibly changed on metallic-red-full (delta=${cmp.maxPaintedChange.toFixed(4)})`)
    }
  }

  // 4. Verify broken control shader FAILS the exact same comparator.
  const brokenCmp = compareOutputs(gpuReport.brokenOut, gpuReport.profileOutputs[0].refOut)
  check(
    brokenCmp.maxDiff > 0.1 && brokenCmp.maxUnmaskedDrift > 0.1,
    `broken shader (missing paint_mask guard) caught by parity check (maxDiff=${brokenCmp.maxDiff.toFixed(4)}, unmaskedDrift=${brokenCmp.maxUnmaskedDrift.toFixed(4)})`,
  )

  // 5. Verify scoped edit on GPU: changes ONLY metallic grazing paint, leaves trim/glass & solid non-metallic paint unchanged.
  const baseMet = unpackOutputs(bodyCoat.ir, toBuf(gpuReport.profileOutputs[0].genOut), bodyRows.length)
  const editMet = unpackOutputs(bodyCoat.ir, toBuf(gpuReport.scopedOutMetallic), bodyRows.length)
  const baseSolid = unpackOutputs(bodyCoat.ir, toBuf(gpuReport.profileOutputs[1].genOut), bodyRows.length)
  const editSolid = unpackOutputs(bodyCoat.ir, toBuf(gpuReport.scopedOutSolid), bodyRows.length)

  let scopedUnmaskedDiff = 0
  let scopedNonMetallicPaintedDiff = 0
  let scopedObliqueMetallicDiff = 0
  for (let i = 0; i < bodyRows.length; i++) {
    const row = bodyRows[i]
    const dMet = maxRgbDiff(editMet[i].albedo, baseMet[i].albedo)
    const dSol = maxRgbDiff(editSolid[i].albedo, baseSolid[i].albedo)
    if (row.paint_mask < 0.5) {
      scopedUnmaskedDiff = Math.max(scopedUnmaskedDiff, dMet, dSol)
    } else if (row.metallic === 0) {
      // In tint-only-solid, flake_gain=0 and metallic=0 => view_flop strength=0 => must be bit-identical.
      scopedNonMetallicPaintedDiff = Math.max(scopedNonMetallicPaintedDiff, dSol)
    }
    if (row.paint_mask === 1.0 && row.ndotv === 0.05 && row.metallic === 0.65) {
      scopedObliqueMetallicDiff = Math.max(scopedObliqueMetallicDiff, dMet)
    }
  }
  check(scopedUnmaskedDiff === 0, `scoped edit leaves unmasked pixels (trim/glass) bit-identical on GPU (diff=${scopedUnmaskedDiff})`)
  check(scopedNonMetallicPaintedDiff === 0, `scoped edit leaves solid non-metallic painted pixels bit-identical on GPU (diff=${scopedNonMetallicPaintedDiff})`)
  check(scopedObliqueMetallicDiff > 0.01, `scoped edit changes oblique metallic painted pixels on GPU (diff=${scopedObliqueMetallicDiff.toFixed(4)})`)

  // 6. Verify non-default flop_color / flop_power / flop_strength params on GPU against exact CPU math.
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x))
  const smoothstep = (e0, e1, x) => {
    const t = clamp((x - e0) / (e1 - e0), 0, 1)
    return t * t * (3 - 2 * t)
  }
  const mix = (a, b, t) => a + (b - a) * t
  const customOut = unpackOutputs(bodyCoat.ir, toBuf(gpuReport.customFlopOut), bodyRows.length)
  let customMaxDiff = 0
  for (let i = 0; i < bodyRows.length; i++) {
    const s = bodyRows[i]
    let c = [...s.albedo]
    if (customFlopParams.tint_weight > 0.001 && s.paint_mask > 0.5) {
      const blend = clamp(customFlopParams.tint_weight, 0, 1) * smoothstep(0.5, 0.65, s.paint_mask)
      const srcLum = c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722
      const refLum = Math.max(customFlopParams.ref_luminance <= 0.001 ? 0.35 : customFlopParams.ref_luminance, 0.015)
      const detail = clamp(srcLum / refLum, 0.25, 1.35)
      c = [
        mix(c[0], customFlopParams.tint_color[0] * detail, blend),
        mix(c[1], customFlopParams.tint_color[1] * detail, blend),
        mix(c[2], customFlopParams.tint_color[2] * detail, blend),
      ]
    }
    const strength = clamp(Math.max(s.metallic * 0.7, customFlopParams.flake_gain), 0, 1) * (s.paint_mask >= 0.5 ? 1 : 0)
    if (strength > 0.001) {
      const flop = Math.pow(clamp(1 - s.ndotv, 0, 1), customFlopParams.flop_power)
      const w = flop * strength * customFlopParams.flop_strength
      c = [
        mix(c[0], c[0] * customFlopParams.flop_color[0], w),
        mix(c[1], c[1] * customFlopParams.flop_color[1], w),
        mix(c[2], c[2] * customFlopParams.flop_color[2], w),
      ]
    }
    customMaxDiff = Math.max(customMaxDiff, maxRgbDiff(customOut[i].albedo, c))
  }
  check(customMaxDiff <= 1e-5, `non-default flop_color/flop_power/flop_strength GPU parity <= 1e-5 (got ${customMaxDiff.toExponential(3)})`)
  check(
    gpuReport.probeResults.length === wgslProbes.length,
    `WebGPU validated all ${wgslProbes.length} WGSL grammar/namespace edge probes (${gpuReport.probeResults.join(', ')})`,
  )

  // 7. Verify unrelated non-car wet-surface shader on GPU.
  const wetOut = unpackOutputs(wetSurface.ir, toBuf(gpuReport.wetOut), wetRows.length)
  let wetDryDrift = 0
  let wetMarkingDrift = 0
  let wetHeadOnDarkened = false
  let wetRoughnessDropped = false
  let wetGrazingSheenBrighter = false
  for (let i = 0; i < wetRows.length; i++) {
    const row = wetRows[i]
    const out = wetOut[i]
    const albDrift = maxRgbDiff(out.albedo, row.albedo.map(Math.fround))
    const rghDrift = Math.abs(out.roughness - Math.fround(row.roughness))
    if (row.wet_mask <= 0.05) {
      wetDryDrift = Math.max(wetDryDrift, albDrift, rghDrift)
    } else if (row.marking_mask >= 0.5) {
      wetMarkingDrift = Math.max(wetMarkingDrift, albDrift, rghDrift)
    } else if (row.wet_mask === 1.0 && row.marking_mask === 0.0 && row.albedo[0] === 0.10) {
      if (row.ndotv === 1.0 && out.albedo[0] < row.albedo[0] * 0.6) wetHeadOnDarkened = true
      if (row.ndotv === 1.0 && out.roughness < 0.2) wetRoughnessDropped = true
      if (row.ndotv === 0.05 && out.albedo[2] > row.albedo[2] * 1.5) wetGrazingSheenBrighter = true
    }
  }
  check(wetDryDrift === 0, `wet-surface preserves dry surface bit-identical on GPU (drift=${wetDryDrift})`)
  check(wetMarkingDrift === 0, `wet-surface preserves painted markings bit-identical on GPU (drift=${wetMarkingDrift})`)
  check(wetHeadOnDarkened, 'wet-surface darkens wet porous surface at head-on view')
  check(wetRoughnessDropped, 'wet-surface smooths roughness on wet porous surface')
  check(wetGrazingSheenBrighter, 'wet-surface adds grazing sky sheen at oblique angle')

  // 7. Summarize paired alternating timing honestly.
  const median = (arr) => {
    const s = [...arr].sort((a, b) => a - b)
    const m = Math.floor(s.length / 2)
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
  }
  const genWallMed = median(gpuReport.bench.genWall)
  const refWallMed = median(gpuReport.bench.refWall)
  const wallRatio = genWallMed / refWallMed
  const hasGpuTs = gpuReport.bench.genGpu.length > 0 && gpuReport.bench.refGpu.length > 0
  const genGpuMed = hasGpuTs ? median(gpuReport.bench.genGpu) : null
  const refGpuMed = hasGpuTs ? median(gpuReport.bench.refGpu) : null
  const gpuRatio = hasGpuTs && refGpuMed > 0 ? genGpuMed / refGpuMed : null

  console.log('\n── Shader Language WebGPU Parity & Paired Timing ──')
  console.log(`adapter: vendor=${gpuReport.adapter.vendor} arch=${gpuReport.adapter.architecture} fallback=${gpuReport.adapter.isFallback} timestampQuery=${gpuReport.adapter.hasTimestamp}`)
  console.log(`parity: ${paramProfiles.length} profiles x ${bodyRows.length} pixels (${paramProfiles.length * bodyRows.length} evals), maxAbsDiff=${overallMaxDiff.toExponential(3)}, unmaskedDrift=${overallUnmaskedDrift}`)
  console.log(`broken control caught: maxDiff=${brokenCmp.maxDiff.toFixed(4)}, unmaskedDrift=${brokenCmp.maxUnmaskedDrift.toFixed(4)}`)
  console.log(`scoped edit GPU proof: unmaskedDiff=${scopedUnmaskedDiff}, solidPaintDiff=${scopedNonMetallicPaintedDiff}, obliqueMetallicDiff=${scopedObliqueMetallicDiff.toFixed(4)}`)
  console.log(`compile (cold, separate from warm): tsCompiler=${compilerMs.toFixed(2)} ms | WebGPU gen=${gpuReport.compileMs.genBody.toFixed(2)} ms, ref=${gpuReport.compileMs.refBody.toFixed(2)} ms, wet=${gpuReport.compileMs.wetSurface.toFixed(2)} ms`)
  console.log(`warm (${gpuReport.bench.measuredRounds} alternating paired rounds x ${gpuReport.bench.evaluationsPerSample.toLocaleString()} evals/sample, ${gpuReport.bench.warmupRounds} warmup):`)
  console.log(`  paced wall median: gen=${genWallMed.toFixed(3)} ms, ref=${refWallMed.toFixed(3)} ms, ratio=${wallRatio.toFixed(3)}x`)
  if (hasGpuTs) {
    console.log(`  GPU timestamp median: gen=${genGpuMed.toFixed(3)} ms, ref=${refGpuMed.toFixed(3)} ms, ratio=${gpuRatio.toFixed(3)}x`)
  } else {
    console.log('  GPU timestamp: unavailable on this adapter')
  }
  if (gpuReport.adapter.isFallback) {
    console.log('  NOTE: ran on a software fallback adapter — hardware GPU timing still required.')
  }

  // Sanity guard on warm execution (never fail on micro-jitter, catch catastrophic >1.5x slowdown).
  const activeRatio = gpuRatio ?? wallRatio
  check(activeRatio <= 1.5, `generated WGSL warm cost within 1.5x of hand-written WGSL (ratio=${activeRatio.toFixed(3)}x)`)

  // 8. macOS WebKit (WKWebView Metal-3) compute parity + 5 WGSL probes + road-runoff timing (#1672).
  const wkSkip = webkitAvailable()
  if (wkSkip) {
    console.log(`  skip WebKit parity/runoff: ${wkSkip}`)
  } else {
    let wk
    try {
      wk = await openWebKit(`${url}/probe/index.html`, { width: 640, height: 480 })
      const loaded = await wk.until(() => document.readyState === 'complete', 15000)
      check(loaded, 'WebKit harness page loaded')
      const wkReport = await wk.evaluate(async (p) => {
        const adapter = await navigator.gpu?.requestAdapter()
        if (!adapter) return { ok: false, reason: 'no WebKit WebGPU adapter' }
        const hasTimestamp = adapter.features.has('timestamp-query')
        const device = await adapter.requestDevice({ requiredFeatures: hasTimestamp ? ['timestamp-query'] : [] })
        const med = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }
        try {
          const compileCompute = async (label, code) => {
            const t0 = performance.now()
            const mod = device.createShaderModule({ label, code })
            const errs = (await mod.getCompilationInfo()).messages.filter((m) => m.type === 'error')
            if (errs.length) throw new Error(`${label}: ${errs.map((e) => e.message).join('; ')}`)
            const pipe = await device.createComputePipelineAsync({ label, layout: 'auto', compute: { module: mod, entryPoint: 'main' } })
            return { pipe, ms: performance.now() - t0 }
          }
          const gen = await compileCompute('wk-gen', p.genBodyHarnessWgsl)
          const ref = await compileCompute('wk-ref', p.refBodyHarnessWgsl)
          const probesOk = []
          for (const pr of p.wgslProbes) { await compileCompute('wk-probe-' + pr.id, pr.wgsl); probesOk.push(pr.id) }
          const runOnce = async (pipe, paramBytes) => {
            const u = device.createBuffer({ size: paramBytes.length, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
            const ib = device.createBuffer({ size: p.bodyInBytes.length, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
            const ob = device.createBuffer({ size: p.bodyOutByteSize, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
            const rb = device.createBuffer({ size: p.bodyOutByteSize, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
            device.queue.writeBuffer(u, 0, new Uint8Array(paramBytes))
            device.queue.writeBuffer(ib, 0, new Uint8Array(p.bodyInBytes))
            const bg = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [
              { binding: 0, resource: { buffer: u } }, { binding: 1, resource: { buffer: ib } }, { binding: 2, resource: { buffer: ob } },
            ] })
            const enc = device.createCommandEncoder()
            const pass = enc.beginComputePass()
            pass.setPipeline(pipe); pass.setBindGroup(0, bg); pass.dispatchWorkgroups(Math.ceil(p.bodyCount / 64)); pass.end()
            enc.copyBufferToBuffer(ob, 0, rb, 0, p.bodyOutByteSize)
            device.queue.submit([enc.finish()])
            await rb.mapAsync(GPUMapMode.READ)
            const bytes = Array.from(new Uint8Array(rb.getMappedRange()))
            rb.unmap(); u.destroy(); ib.destroy(); ob.destroy(); rb.destroy()
            return bytes
          }
          const genOut = await runOnce(gen.pipe, p.profileParamBytes[0].bytes)
          const refOut = await runOnce(ref.pipe, p.profileParamBytes[0].bytes)
          // Paired warm compute timing on WebKit
          const BENCH_PIXELS = 262144, DISPATCHES = 8
          const benchIn = new Float32Array(BENCH_PIXELS * p.bodyInWords)
          const srcF = new Float32Array(new Uint8Array(p.bodyInBytes).buffer)
          for (let i = 0; i < BENCH_PIXELS; i++) {
            const sr = (i % p.bodyCount) * p.bodyInWords, dr = i * p.bodyInWords
            for (let w = 0; w < p.bodyInWords; w++) benchIn[dr + w] = srcF[sr + w]
          }
          const bi = device.createBuffer({ size: benchIn.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
          const bo = device.createBuffer({ size: BENCH_PIXELS * p.bodyOutBytesPerRow, usage: GPUBufferUsage.STORAGE })
          const bu = device.createBuffer({ size: p.profileParamBytes[0].bytes.length, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
          device.queue.writeBuffer(bi, 0, benchIn); device.queue.writeBuffer(bu, 0, new Uint8Array(p.profileParamBytes[0].bytes))
          const mkBg = (pipe) => device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [
            { binding: 0, resource: { buffer: bu } }, { binding: 1, resource: { buffer: bi } }, { binding: 2, resource: { buffer: bo } },
          ] })
          const gBg = mkBg(gen.pipe), rBg = mkBg(ref.pipe)
          const qs = hasTimestamp ? device.createQuerySet({ type: 'timestamp', count: 2 }) : null
          const qr = hasTimestamp ? device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }) : null
          const qrd = hasTimestamp ? device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }) : null
          const timeB = async (pipe, bg) => {
            const enc = device.createCommandEncoder()
            const pass = enc.beginComputePass(qs ? { timestampWrites: { querySet: qs, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } } : {})
            pass.setPipeline(pipe); pass.setBindGroup(0, bg)
            const groups = Math.ceil(BENCH_PIXELS / 64)
            for (let d = 0; d < DISPATCHES; d++) pass.dispatchWorkgroups(groups)
            pass.end()
            if (qs) { enc.resolveQuerySet(qs, 0, 2, qr, 0); enc.copyBufferToBuffer(qr, 0, qrd, 0, 16) }
            const w0 = performance.now()
            device.queue.submit([enc.finish()])
            await device.queue.onSubmittedWorkDone()
            const wallMs = performance.now() - w0
            let gpuMs = null
            if (qrd) { await qrd.mapAsync(GPUMapMode.READ); const [a, b] = new BigUint64Array(qrd.getMappedRange()); gpuMs = Number(b - a) / 1e6; qrd.unmap() }
            return { wallMs, gpuMs }
          }
          for (let i = 0; i < 4; i++) { await timeB(gen.pipe, gBg); await timeB(ref.pipe, rBg) }
          const gGpu = [], rGpu = []
          for (let i = 0; i < 16; i++) {
            const [g, f] = i % 2 === 0 ? [await timeB(gen.pipe, gBg), await timeB(ref.pipe, rBg)] : [await timeB(ref.pipe, rBg), await timeB(gen.pipe, gBg)].reverse()
            if (g.gpuMs > 0 && f.gpuMs > 0) { gGpu.push(g.gpuMs); rGpu.push(f.gpuMs) }
          }
          bi.destroy(); bo.destroy(); bu.destroy()
          // Road-runoff compute dispatch & budget check on WebKit Metal-3
          const { GLOBALS, GLOBALS_BYTES, GLOBALS_LIGHT_SUN_F32: light, MAX_LEVELS, SUNLIT } = await import('/page/march.ts')
          const { ROAD_BASIS, ROAD_SIDE, ROAD_WORDS } = await import('/page/road-surface.ts')
          const { SKY_COLUMN, treeCommonWgsl } = await import('/page/march-trace.ts')
          const { createRoadRunoff } = await import('/page/road-runoff.ts')
          const { STORAGE, UNIFORM, COPY_DST } = GPUBufferUsage
          const upload = (v, u = STORAGE) => { const b = device.createBuffer({ size: v.byteLength, usage: u | COPY_DST }); device.queue.writeBuffer(b, 0, v); return b }
          const X = 516096, Z = 663552
          const fields = new Float32Array(GLOBALS_BYTES / 4), bits = new Uint32Array(fields.buffer)
          fields.set([256, 80, 256]); bits[15] = 1; fields[24] = 1 / 32; fields[17] = fields[28] = fields[34] = fields[39] = 1
          fields.set([512, 256, 512], 40); bits.set([X, 0, Z], 48)
          bits.fill(0xffffffff, 36 + MAX_LEVELS * 20 + 4, 36 + MAX_LEVELS * 20 + 12)
          fields[light + 3] = fields[light + 28] = fields[light + 29] = 1; fields[light + 43] = X; fields[light + 47] = Z
          const globals = upload(fields, UNIFORM)
          const top = new Uint32Array(332)
          for (let z = 0; z < 8; z++) for (let x = 0; x < 8; x++) { const k = x + z * 8; top[k] = 0x80000006; top[264 + k] = 64 }
          top.fill(0xffffffff, 256, 264)
          const world = { options: { grid: [8, 4, 8] }, stride: top.length, topBuffer: upload(top), poolBuffer: device.createBuffer({ size: 16, usage: STORAGE }) }
          const survey = new Float32Array(ROAD_WORDS).fill(64); survey.set([X - 380, Z - 380])
          for (let j = 0; j < ROAD_SIDE; j++) survey[2 + ROAD_SIDE ** 2 + j * ROAD_SIDE + 60] = 65
          const sun = device.createTexture({ size: [512, 512, 1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
          device.queue.writeTexture({ texture: sun }, new Float32Array(512 * 512).fill(200, 512 * 256), { bytesPerRow: 2048 }, [512, 512])
          const r0 = performance.now()
          const flow = await createRoadRunoff(device, world, globals, upload(survey), sun.createView({ dimension: '2d-array' }),
            GLOBALS + treeCommonWgsl(world) + SKY_COLUMN + SUNLIT + ROAD_BASIS)
          const runoffBuildMs = performance.now() - r0
          const runoffGpu = []
          const eye = [X + 256, 80, Z + 256]
          let t = 0
          for (let i = 0; i < 16; i++) {
            const enc = device.createCommandEncoder()
            flow.advance(enc, eye, t += 0.11, 1, true, qs ? { querySet: qs, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } : undefined)
            if (qs) { enc.resolveQuerySet(qs, 0, 2, qr, 0); enc.copyBufferToBuffer(qr, 0, qrd, 0, 16) }
            device.queue.submit([enc.finish()])
            if (qrd) { await qrd.mapAsync(GPUMapMode.READ); const [a, b] = new BigUint64Array(qrd.getMappedRange()); runoffGpu.push(Number(b - a) / 1e6); qrd.unmap() }
            else await device.queue.onSubmittedWorkDone()
          }
          flow.destroy(); qs?.destroy(); qr?.destroy(); qrd?.destroy(); globals.destroy(); sun.destroy()
          return {
            ok: true, hasTimestamp, probesOk, genOut, refOut,
            compileMs: { gen: gen.ms, ref: ref.ms, runoff: runoffBuildMs },
            warmGpuMed: gGpu.length ? [med(gGpu), med(rGpu)] : null,
            runoffWarmMedMs: runoffGpu.length > 4 ? med(runoffGpu.slice(4)) : null,
          }
        } finally { device.destroy() }
      }, {
        genBodyHarnessWgsl, refBodyHarnessWgsl, wgslProbes, bodyInBytes, profileParamBytes,
        bodyCount: bodyRows.length, bodyInWords: bodyCoat.ir.inputLayout.wordSize,
        bodyOutBytesPerRow: bodyCoat.ir.outputLayout.byteSize,
        bodyOutByteSize: bodyRows.length * bodyCoat.ir.outputLayout.byteSize,
      })
      check(wkReport.ok, `WebKit Metal-3 WebGPU initialized${wkReport.reason ? `: ${wkReport.reason}` : ''}`)
      if (wkReport.ok) {
        const wkCmp = compareOutputs(wkReport.genOut, wkReport.refOut)
        check(wkCmp.maxDiff <= 1e-5 && wkCmp.maxUnmaskedDrift === 0,
          `WebKit body-coat parity maxDiff=${wkCmp.maxDiff.toExponential(3)}, unmaskedDrift=${wkCmp.maxUnmaskedDrift}`)
        check(wkReport.probesOk.length === wgslProbes.length,
          `WebKit validated all ${wgslProbes.length} WGSL probes (${wkReport.probesOk.join(', ')})`)
        if (wkReport.hasTimestamp) {
          check(wkReport.warmGpuMed !== null, 'WebKit timestamp-query produced valid warm GPU timing pairs')
          if (wkReport.warmGpuMed) {
            const wkRatio = wkReport.warmGpuMed[0] / wkReport.warmGpuMed[1]
            console.log(`WebKit warm GPU median: gen=${wkReport.warmGpuMed[0].toFixed(3)} ms, ref=${wkReport.warmGpuMed[1].toFixed(3)} ms, ratio=${wkRatio.toFixed(3)}x`)
            check(wkRatio <= 1.5, `WebKit generated WGSL warm cost within 1.5x of hand-written (ratio=${wkRatio.toFixed(3)}x)`)
          }
          check(wkReport.runoffWarmMedMs != null, 'WebKit timestamp-query produced valid road-runoff timing samples')
          if (wkReport.runoffWarmMedMs != null) {
            console.log(`WebKit road-runoff: build=${wkReport.compileMs.runoff.toFixed(1)} ms, warm GPU median=${wkReport.runoffWarmMedMs.toFixed(4)} ms (budget <= 0.45 ms)`)
            check(wkReport.runoffWarmMedMs > 0 && wkReport.runoffWarmMedMs <= 0.45,
              `WebKit road-runoff dispatch fits inside 0.45 ms road budget (${wkReport.runoffWarmMedMs.toFixed(4)} ms)`)
          }
        } else {
          console.log('WebKit adapter did not advertise timestamp-query; GPU timing assertions skipped')
        }
      }
    } finally {
      wk?.close()
    }
  }
} catch (error) {
  check(false, error instanceof Error ? (error.stack ?? error.message) : String(error))
}

await finish('shader-gpu-parity')
