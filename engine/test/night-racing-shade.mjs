// Night driving: retroreflection and wet streaks (march-shade.ts, restir.ts), tyre rubber that lasts lap after lap
// (decals.ts `tireSkid`), and history blends that settle in the same wall-clock time at 30, 60 and 120 fps
// (taa.ts, restir.ts, froxel-fog.ts).
//
//   1. dt blending: the 60 Hz constants become `1 - exp(-dt / tau)`; an EMA reaches the same value at the same
//      time at 30, 60 and 120 Hz, and the old fixed per-frame blend does not (the check fails on the old code).
//   2. tireSkid: a sixth decal kind, laid as a ribbon or a slip-widened patch; the same line driven again renews
//      its mark instead of taking a slot; rain washes it at the same rate at any frame rate, slower than wallSkid.
//   3. WGSL: the real march-shade module (built by march.ts for a surveyed world, so the lane-paint mask is in it),
//      the decal library, the shared night-surface and dt helpers, and the real TAA, ReSTIR and froxel pipelines
//      compile in Chrome; the WGSL dt helpers match the TypeScript ones numerically on the GPU; TAA hands its shader
//      the caller's dt; the retro lobe answers a headlight under a chase camera (paint and signs) and not a lamp
//      overhead; the wet streak grows with wetness and is zero on a dry road.
//
//   node engine/test/night-racing-shade.mjs
import { start } from './kit.mjs'

const { dtBlendAlpha, dtSampleCap, frameRatio, TEMPORAL_DT_MAX } = await import('../page/taa.ts')
const { DECAL_KINDS, DecalRingBuffer, TIRE_SKID_TTL, tireSkidToDecal } = await import('../page/decals.ts')
const { DENOISE_ALPHA_60HZ } = await import('../page/restir.ts')
const { WAKE_ALPHA_60HZ } = await import('../page/froxel-fog.ts')

const { url, page: open, check, finish } = await start()
const near = (a, b, eps) => Math.abs(a - b) <= eps

try {
  // ── 1. dt-normalized history blends ───────────────────────────────────────────────────────────────────────────────
  console.log('\n1. dt blending: the same wall-clock convergence at 30, 60 and 120 Hz')
  // An EMA from 0 toward 1, sampled at times all three rates land on exactly (whole 30 Hz frames).
  const ema = (alphaFor, hz, seconds) => {
    let y = 0
    const frames = Math.round(seconds * hz)
    for (let i = 0; i < frames; i++) y += alphaFor(1 / hz) * (1 - y)
    return y
  }
  for (const [name, a60] of [['froxel temporalAlpha', 0.1], ['ReSTIR denoise', DENOISE_ALPHA_60HZ], ['froxel wake', WAKE_ALPHA_60HZ]]) {
    for (const t of [0.1, 0.2, 0.5]) {
      const y = [30, 60, 120].map((hz) => ema((dt) => dtBlendAlpha(a60, dt), hz, t))
      check(near(y[0], y[1], 1e-9) && near(y[2], y[1], 1e-9),
        `${name} ${a60}: at ${t}s 30/60/120 Hz reach ${y.map((v) => v.toFixed(6)).join(' / ')}`)
    }
    // The old per-frame blend: the same check fails on it (30 Hz lags 60 Hz by a visible margin).
    const old = [30, 60, 120].map((hz) => ema(() => a60, hz, 0.1))
    check(Math.abs(old[0] - old[1]) > 0.04 && Math.abs(old[2] - old[1]) > 0.004,
      `${name}: the old fixed per-frame blend differs by rate (${old.map((v) => v.toFixed(4)).join(' / ')}), so the check above can fail`)
    check(near(dtBlendAlpha(a60, 1 / 60), a60, 1e-12), `${name}: unchanged at exactly 60 Hz (${dtBlendAlpha(a60, 1 / 60)})`)
  }
  // Sample caps (TAA's 10..18 and 5.5 frames, ReSTIR's M_max 20) as the same window in seconds.
  for (const n60 of [5.5, 10, 18, 20]) {
    const caps = [30, 60, 120].map((hz) => dtSampleCap(n60, 1 / hz))
    // The share of history a full cap keeps after 0.2 s is the same at every rate.
    const kept = caps.map((c, i) => Math.pow(1 - 1 / c, 0.2 * [30, 60, 120][i]))
    check(near(kept[0], kept[1], 1e-9) && near(kept[2], kept[1], 1e-9) && near(caps[1], n60, 1e-9),
      `cap of ${n60} frames at 60 Hz is ${caps.map((c) => c.toFixed(2)).join(' / ')} at 30/60/120 Hz (keeps ${kept[1].toFixed(5)} after 0.2 s)`)
  }
  check(near(dtBlendAlpha(0.1, 1.0), dtBlendAlpha(0.1, TEMPORAL_DT_MAX), 1e-12) && dtBlendAlpha(0.1, 1.0) < 0.9,
    `a 1 s hitch blends as a 1/15 s frame (${dtBlendAlpha(0.1, 1.0).toFixed(4)}), so one stall does not wipe history`)
  check(near(dtBlendAlpha(0.1, Number.NaN), 0.1, 1e-12) && near(dtBlendAlpha(0.1, 0), 0.1, 1e-12) && frameRatio(-1) === 1,
    'a missing, zero or negative dt counts as a 60 Hz frame (what every pass assumes when its caller gives none)')

  // ── 2. tireSkid ───────────────────────────────────────────────────────────────────────────────────────────────────
  console.log('\n2. tireSkid: ring buffer, multi-lap wear and rain wash-off')
  const kinds = Object.values(DECAL_KINDS)
  check(DECAL_KINDS.tireSkid === 5 && new Set(kinds).size === kinds.length && Math.max(...kinds) < 16,
    `tireSkid is kind ${DECAL_KINDS.tireSkid}, distinct and inside the 4-bit kind field`)
  // A corner: four stamps around a quarter circle of radius 120 cells (12 m), 2.4 cell tread.
  const arc = (i, r = 120, lateral = 0) => {
    const a = (i / 4) * Math.PI / 2
    return [Math.cos(a) * (r + lateral), 0, Math.sin(a) * (r + lateral)]
  }
  {
    const ring = new DecalRingBuffer(6)
    const lap = (strength, slip) => { const ids = []; for (let i = 0; i < 4; i++) ids.push(ring.addTireSkid({ from: arc(i), to: arc(i + 1), strength, slip })); return ids }
    const ids1 = lap(0.5, 0.2)
    const before = ring.list().map((d) => d.opacity)
    for (let s = 0; s < 60 * 5; s++) ring.step(1 / 60, 0)
    const ids2 = lap(0.5, 0.2)
    const after = ring.list()
    check(ring.count === 4 && ids2.every((id, i) => id === ids1[i]),
      `a second lap over the same line renews its 4 marks instead of taking slots (count ${ring.count}, same ids ${ids2.every((id, i) => id === ids1[i])})`)
    check(after.every((d, i) => d.opacity > before[i] + 0.05 && d.age === 0),
      `lap 2 darkens each mark (${before.map((o) => o.toFixed(2)).join(',')} -> ${after.map((d) => d.opacity.toFixed(2)).join(',')}) and renews its life`)
    // A line 3 m off is a different line.
    ring.addTireSkid({ from: arc(0, 120, 30), to: arc(1, 120, 30) })
    check(ring.count === 5, `a parallel line 3 m away lays its own mark (count ${ring.count})`)
    for (let i = 0; i < 4; i++) ring.addTireSkid({ from: [1000 + i * 100, 0, 0], to: [1040 + i * 100, 0, 0] })
    check(ring.count === 6 && ring.evicted === 3, `the ring holds 6 and evicts the oldest past it (count ${ring.count}, evicted ${ring.evicted})`)
  }
  {
    const ribbon = tireSkidToDecal({ from: [0, 0, 0], to: [20, 0, 0], width: 2.4, slip: 0 })
    const patch = tireSkidToDecal({ from: [0, 0, 0], to: [20, 0, 0], width: 2.4, slip: 1 })
    check(near(patch.halfHeight / ribbon.halfHeight, 2.6, 1e-9) && ribbon.tangent?.[0] === 1,
      `slip widens the ribbon into a patch (${ribbon.halfHeight} -> ${patch.halfHeight} cells) along the way it went`)
    const ring = new DecalRingBuffer(4)
    ring.addTireSkid({ from: [0, 0, 0], to: [20, 0, 0], slip: 0.6, strength: 0.8 })
    ring.pack([0, 0, 0], 0, 0)
    const f = ring.stagingF32
    check((f[8 + 16] & 15) === 5 && (f[8 + 18] >>> 16) === Math.round(0.6 * 255) && near(f[8 + 15], 0.8, 1e-6),
      `packed: kind ${f[8 + 16] & 15}, slip byte ${f[8 + 18] >>> 16} (${Math.round(0.6 * 255)} expected), opacity ${f[8 + 15].toFixed(2)}`)
  }
  {
    // Rain wash-off integrates the same at 30, 60 and 120 Hz, and rubber resists it better than a wall scuff.
    const washed = [30, 60, 120].map((hz) => {
      const ring = new DecalRingBuffer(4)
      ring.addTireSkid({ from: [0, 0, 0], to: [20, 0, 0] })
      ring.add({ kind: 'wallSkid', position: [0, 0, 50], normal: [0, 1, 0], halfWidth: 10 })
      for (let i = 0; i < 60 * hz; i++) ring.step(1 / hz, 1)
      const l = ring.list()
      return { tire: l.find((d) => d.kind === 'tireSkid')?.washProgress ?? 1, wall: l.find((d) => d.kind === 'wallSkid')?.washProgress ?? 1 }
    })
    check(near(washed[0].tire, washed[1].tire, 1e-6) && near(washed[2].tire, washed[1].tire, 1e-6) && washed[1].tire > 0.2,
      `60 s of rain washes tyre rubber ${washed.map((w) => w.tire.toFixed(5)).join(' / ')} at 30/60/120 Hz`)
    check(washed[1].tire < washed[1].wall * 0.5,
      `rubber washes slower than a wall scuff (${washed[1].tire.toFixed(3)} vs ${washed[1].wall.toFixed(3)})`)
    const dry = new DecalRingBuffer(4)
    dry.addTireSkid({ from: [0, 0, 0], to: [20, 0, 0] })
    dry.add({ kind: 'wallSkid', position: [0, 0, 50], normal: [0, 1, 0], halfWidth: 10 })
    for (let i = 0; i < 6000; i++) dry.step(0.1, 0)
    check(TIRE_SKID_TTL >= 600 && dry.list().length === 1 && dry.list()[0].kind === 'tireSkid',
      `dry, rubber outlasts ten minutes of laps (ttl ${TIRE_SKID_TTL} s) while a wall scuff (90 s) is gone`)
  }

  // ── 3. WGSL in Chrome ─────────────────────────────────────────────────────────────────────────────────────────────
  console.log('\n3. WGSL: real modules compile, and the WGSL dt helpers match TypeScript on the GPU')
  const shadeSources = await marchShadeSources()
  check(shadeSources.length > 0 && shadeSources.every((s) => s.code.includes('retroLocalLights(') && s.code.includes('retro = RETRO_PAINT * paint')),
    `march.ts builds ${shadeSources.length} march-shade module(s) for a surveyed world with the retro loop and the lane-paint mask`)
  check(shadeSources.every(({ code }) => {
    // The GPU lobe test below only helps if a headlight can reach it in an ordinary street scene.
    const start = code.indexOf('fn litPrimary('), call = code.indexOf('let retroAdd = retroLocalLights(', start)
    const before = code.slice(start, call).replace(/\/\/[^\n]*/g, '')
    // The painted surface is drawn unless the studio backdrop itself was hit.
    // Neither its setup nor the studio tube lights may enclose this call.
    const street = before.replace(/if \(!neonVWallHit\) \{\s*(?=if \((?:\(HAS_ROAD \|\| HAS_MASONRY\) && )?USE_CLUSTER_LIGHTS && retro )/, '')
    return start >= 0 && call > start && street.split('{').length - street.split('}').length === 2
      && /if \((?:\(HAS_ROAD \|\| HAS_MASONRY\) && )?USE_CLUSTER_LIGHTS && retro [^{]+\{\s*$/.test(street)
  }), 'retroreflection is reachable with the studio floor, backdrop and tubes all off')

  const page = await open({ size: [320, 200], dpr: 1 })
  const harness = `${url}/night-racing-shade-harness.html`
  await page.route(harness, (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>night racing shade</title>' }))
  await page.goto(harness)
  const ratios = [0.5, 1, 2]
  const gpu = await page.evaluate(async ({ shadeSources, ratios }) => {
    const [{ openGpu }, { DECAL_WGSL }, { NIGHT_SURFACE_WGSL, createRestirDI }, { DT_BLEND_WGSL, createTaa }, { createFroxelFog }] = await Promise.all([
      import('/probe/gpu.ts'), import('/page/decals.ts'), import('/page/restir.ts'), import('/page/taa.ts'), import('/page/froxel-fog.ts'),
    ])
    const { device } = await openGpu()
    const compile = async (label, code) => {
      device.pushErrorScope('validation')
      const module = device.createShaderModule({ label, code })
      const [info, err] = await Promise.all([module.getCompilationInfo(), device.popErrorScope()])
      const errors = info.messages.filter((m) => m.type === 'error').map((m) => `${m.lineNum}:${m.linePos} ${m.message}`)
      if (err) errors.push(err.message)
      return { label, errors, module }
    }
    const out = { compiled: [], built: [], twin: null, taaRatios: [] }
    const snippets = [
      ['DECAL_WGSL', DECAL_WGSL + '\n@group(0) @binding(0) var<storage, read> worldDecals: WorldDecalBuffer;'],
      ['NIGHT_SURFACE_WGSL', NIGHT_SURFACE_WGSL],
      ['DT_BLEND_WGSL', DT_BLEND_WGSL],
      ...shadeSources.map((s) => [`march-shade (${s.label}, f16=${s.f16})`, s.code]),
    ]
    for (const [label, code] of snippets) {
      if (code.includes('enable f16') && !device.features.has('shader-f16')) { out.compiled.push({ label, errors: [], skipped: true }); continue }
      const r = await compile(label, code)
      out.compiled.push({ label, errors: r.errors })
    }
    // The real passes: their constructors compile every pipeline and throw on any WGSL error.
    for (const [label, make] of [
      ['TAA', () => createTaa(device, [320, 200])],
      ['ReSTIR (scene)', () => createRestirDI(device, { maxSize: [320, 200], evalMode: 'scene' })],
      ['froxel fog', () => createFroxelFog(device, [40, 24, 16])],
    ]) {
      try { const p = await make(); p.destroy?.(); out.built.push({ label, error: null }) } catch (e) { out.built.push({ label, error: String(e?.message ?? e) }) }
    }
    // TAA plumbing: the dt a caller hands resolve() reaches the shader as dt * 60 (a missing one as 1).
    {
      const labels = new WeakMap()
      const origCreate = device.createBuffer.bind(device)
      device.createBuffer = (desc) => { const b = origCreate(desc); labels.set(b, desc?.label); return b }
      const ratiosSeen = []
      const origWrite = device.queue.writeBuffer.bind(device.queue)
      device.queue.writeBuffer = (buffer, offset, data, ...rest) => {
        if (labels.get(buffer) === 'taa-params') ratiosSeen.push(new Float32Array(data instanceof ArrayBuffer ? data : data.buffer)[24])
        return origWrite(buffer, offset, data, ...rest)
      }
      const W = 64, H = 32
      const tex = (format, usage) => device.createTexture({ size: [W, H], format, usage }).createView()
      const color = tex('rgba16float', GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT)
      const depth = tex('depth32float', GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT)
      const velocity = tex('rg16float', GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT)
      const taa = await createTaa(device, [W, H])
      for (const dt of [1 / 30, 1 / 60, 1 / 120, undefined]) {
        const enc = device.createCommandEncoder()
        taa.resolve(enc, { color, depth, velocity, renderSize: [W, H], allocSize: [W, H], outputSize: [W, H], jitter: [0, 0], dt, sharpness: 0 })
        device.queue.submit([enc.finish()])
      }
      await device.queue.onSubmittedWorkDone()
      taa.destroy()
      device.queue.writeBuffer = origWrite
      device.createBuffer = origCreate
      out.taaRatios = ratiosSeen
    }
    // The WGSL twins, evaluated on the GPU: dtAlpha/dtCap per ratio, and an EMA run for 0.2 s at each rate; then the
    // night-surface lobes at real driving geometry (cells: 1 m = 10).
    const code = `${DT_BLEND_WGSL}
${NIGHT_SURFACE_WGSL}
@group(0) @binding(0) var<storage, read_write> outv: array<f32>;
@compute @workgroup_size(1) fn main() {
  let up = vec3f(0.0, 1.0, 0.0);
  // Lane paint 20 m ahead of a headlight 0.75 m up; a chase camera 6 m behind and 2 m above the headlight.
  let P = vec3f(0.0, 0.0, 0.0);
  let head = vec3f(0.0, 7.5, -200.0);
  let eye = vec3f(0.0, 27.5, -260.0);
  let rd = normalize(P - eye);
  outv[12] = retroReturn(normalize(head - P), rd, up);
  // A street lamp 8 m up, 1 m to the side of the same spot.
  outv[13] = retroReturn(normalize(vec3f(10.0, 80.0, 0.0) - P), rd, up);
  // A sign 50 m ahead, 2.5 m up, facing the car; the same headlight and eye.
  let S = vec3f(0.0, 25.0, 300.0);
  outv[14] = retroReturn(normalize(head - S), normalize(S - eye), vec3f(0.0, 0.0, -1.0));
  // The same sign lit by a headlight 8 m to the side of the eye's line: a slanted, off-line return.
  outv[15] = retroReturn(normalize(vec3f(80.0, 7.5, -200.0) - S), normalize(S - eye), vec3f(0.0, 0.0, -1.0));
  // The wet streak of an oncoming headlight 30 m off, mirrored in the road: dry, damp and soaked.
  let back = reflect(rd, up);
  let side = normalize(vec2f(-rd.z, rd.x) + vec2f(0.00001, 0.0));
  let L = normalize(vec3f(3.0, 7.5, 300.0) - P);
  let ndh = max(dot(up, normalize(L - rd)), 0.0);
  outv[16] = wetLightSheen(back, side, L, ndh, 0.0);
  outv[17] = wetLightSheen(back, side, L, ndh, 0.5);
  outv[18] = wetLightSheen(back, side, L, ndh, 1.0);
  outv[19] = 0.0;
  let r = array<f32, 3>(${ratios.map((r) => r.toFixed(1)).join(', ')});
  for (var i = 0u; i < 3u; i++) {
    outv[i * 4u + 0u] = dtAlpha(0.1, r[i]);
    outv[i * 4u + 1u] = dtAlpha(0.24, r[i]);
    outv[i * 4u + 2u] = dtCap(20.0, r[i]);
    var y = 0.0;
    let frames = u32(round(12.0 / r[i]));
    for (var f = 0u; f < frames; f++) { y += dtAlpha(0.1, r[i]) * (1.0 - y); }
    outv[i * 4u + 3u] = y;
  }
}`
    const { module, errors } = await compile('dt twin', code)
    if (errors.length) { out.twin = { errors }; return out }
    const pipe = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } })
    const buf = device.createBuffer({ size: 80, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
    const read = device.createBuffer({ size: 80, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const enc = device.createCommandEncoder()
    const pass = enc.beginComputePass()
    pass.setPipeline(pipe)
    pass.setBindGroup(0, device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: buf } }] }))
    pass.dispatchWorkgroups(1)
    pass.end()
    enc.copyBufferToBuffer(buf, 0, read, 0, 80)
    device.queue.submit([enc.finish()])
    await read.mapAsync(GPUMapMode.READ)
    out.twin = { values: Array.from(new Float32Array(read.getMappedRange().slice(0))), errors: [] }
    read.unmap()
    device.destroy()
    return out
  }, { shadeSources, ratios })

  for (const c of gpu.compiled) {
    check(c.errors.length === 0, `${c.label} ${c.skipped ? 'skipped (no shader-f16 on this GPU)' : `compiles (${c.errors.length} errors)`}${c.errors.length ? `\n    ${c.errors.slice(0, 6).join('\n    ')}` : ''}`)
  }
  for (const b of gpu.built) check(!b.error, `${b.label} pipelines build${b.error ? `: ${b.error}` : ''}`)
  if (gpu.twin?.errors?.length) {
    check(false, `dt twin compiles\n    ${gpu.twin.errors.join('\n    ')}`)
  } else {
    const v = gpu.twin.values
    ratios.forEach((r, i) => {
      const dt = r / 60
      const ok = near(v[i * 4], dtBlendAlpha(0.1, dt), 1e-5) && near(v[i * 4 + 1], dtBlendAlpha(0.24, dt), 1e-5) && near(v[i * 4 + 2], dtSampleCap(20, dt), 1e-3)
      check(ok, `WGSL at ${60 / r} Hz: dtAlpha(0.1) ${v[i * 4].toFixed(6)}, dtAlpha(0.24) ${v[i * 4 + 1].toFixed(6)}, dtCap(20) ${v[i * 4 + 2].toFixed(3)} match TypeScript`)
    })
    const y = [0, 1, 2].map((i) => v[i * 4 + 3])
    check(near(y[0], y[1], 1e-5) && near(y[2], y[1], 1e-5), `WGSL EMA after 0.2 s at 120/60/30 Hz: ${y.map((x) => x.toFixed(6)).join(' / ')}`)
    check(v[12] > 0.5, `lane paint 20 m ahead returns ${v[12].toFixed(3)} of its peak to a chase camera (the headlight is 2 degrees above the road)`)
    check(v[13] < 0.01, `a street lamp overhead returns ${v[13].toExponential(2)} off the same paint (retroreflection is for the light behind the eye)`)
    check(v[14] > 0.5 && v[15] < v[14] * 0.5, `a sign 50 m ahead returns ${v[14].toFixed(3)} to the headlight under the eye and ${v[15].toFixed(3)} to one 8 m aside`)
    check(v[16] === 0 && v[18] > v[17] * 2 && v[17] > 0, `wet streak: dry ${v[16]}, damp ${v[17].toFixed(4)}, soaked ${v[18].toFixed(4)} (dry roads, and so the day, are untouched)`)
  }
  const r = gpu.taaRatios
  check(r.length === 4 && near(r[0], 2, 1e-6) && near(r[1], 1, 1e-6) && near(r[2], 0.5, 1e-6) && near(r[3], 1, 1e-6),
    `TAA resolve hands its shader dt * 60: ${r.map((x) => x.toFixed(3)).join(' / ')} for 1/30, 1/60, 1/120 s and none`)
} catch (e) {
  check(false, `the check threw: ${e?.stack ?? e}`)
} finally {
  await finish('night-racing-shade')
}

/**
 * The march-shade WGSL exactly as march.ts builds it for a surveyed (Bay) world, captured from a stand-in device in Node
 * (as webkit-gpu-lifecycle.mjs drives march.ts), for the real device in Chrome to compile.
 */
async function marchShadeSources() {
  const saved = {}
  const stubs = {
    navigator: { maxTouchPoints: 0, userAgent: 'node' },
    screen: { width: 1728, height: 924 },
    location: { search: '?gtao=0&sun_compute=0&gi=0' },
    GPUBufferUsage: { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 },
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    GPUMapMode: { READ: 1, WRITE: 2 },
  }
  for (const [k, v] of Object.entries(stubs)) {
    saved[k] = Object.getOwnPropertyDescriptor(globalThis, k)
    if (!(k in globalThis)) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true })
  }
  const sources = []
  try {
    const { marcher } = await import('../page/march.ts')
    for (const f16 of [false, true]) {
      const buffer = (size = 64) => ({ size, destroy() {}, mapAsync: async () => {}, getMappedRange: () => new ArrayBuffer(size), unmap() {} })
      const device = {
        features: new Set(f16 ? ['shader-f16'] : []),
        limits: {},
        createShaderModule({ label, code }) {
          if (/shade/.test(label ?? '') && code.includes('fn litPrimary')) sources.push({ label, code, f16 })
          return { label, async getCompilationInfo() { return { messages: [] } } }
        },
        createBuffer: (d) => buffer(d?.size ?? 64),
        createTexture: () => ({ createView: () => ({}), destroy() {} }),
        createSampler: () => ({}),
        createBindGroupLayout: () => ({}),
        createPipelineLayout: () => ({}),
        createBindGroup: () => ({}),
        createComputePipeline: () => ({}),
        createComputePipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
        createRenderPipeline: () => ({}),
        createRenderPipelineAsync: async () => ({}),
        createCommandEncoder: () => ({
          beginRenderPass: () => ({ setViewport() {}, setScissorRect() {}, setPipeline() {}, setBindGroup() {}, setVertexBuffer() {}, setIndexBuffer() {}, draw() {}, drawIndexed() {}, end() {} }),
          beginComputePass: () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, dispatchWorkgroupsIndirect() {}, end() {} }),
          copyBufferToBuffer() {}, copyTextureToTexture() {}, copyBufferToTexture() {}, clearBuffer() {},
          finish: () => ({}),
        }),
        queue: { writeBuffer() {}, writeTexture() {}, submit() {}, onSubmittedWorkDone: () => Promise.resolve() },
        lost: new Promise(() => {}),
      }
      const world = {
        options: { grid: [8, 8, 8], surveyedWalls: true, bricks: true, fineSun: false, fine: 0 },
        levels: Array.from({ length: 8 }, (_, i) => ({ index: i, grid: [8, 8, 8], origin: [0, 0, 0], whole: { low: [0, 0, 0], high: [8, 8, 8] }, roof: 1000, roofs: [1000, 1000, 1000, 1000] })),
        stride: 1024, poolBuffer: buffer(4096), topBuffer: buffer(4096), flush() {}, wholeFrom: () => 0,
        info: () => ({ origin: [0, 0, 0], wrap: [0, 0, 0], roof: 1000, roofs: [1000, 1000, 1000, 1000] }),
      }
      await marcher(device, 'rg11b10ufloat', world, false, true, [320, 200])
    }
  } finally {
    for (const [k, d] of Object.entries(saved)) {
      if (d) Object.defineProperty(globalThis, k, d)
      else delete globalThis[k]
    }
  }
  // One module per distinct source is enough for the compiler.
  const seen = new Set()
  return sources.filter((s) => (seen.has(s.code) ? false : (seen.add(s.code), true)))
}
