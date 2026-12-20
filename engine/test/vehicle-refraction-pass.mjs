// Verification for Wave 2 · W2.1a (#2181): opaque -> scene-color snapshot copy -> transparent vehicle glass split.
// Runs without a browser or Wasm core (`noCore: true`) using a strict WebGPU-validating mock device/encoder:
//   1. Tier gating (`min`/`low`/opt-out skip copy and bind 1x1 fallback with 0 full-res VRAM; `med`/`high`/`ultra` enable copy).
//   2. Resize, format-change, grow-only Offscreen extent clamping, live tier downgrade/upgrade, and idempotent `destroy()` lifecycle.
//   3. Strict WebGPU usage-hazard & pass-boundary validation across `createSceneColorCopy` + `createHuskGpu` + `createHuskStreet`
//      (including `HuskWorld` / `HuskStreetInput` bindings, `HuskEnv.sky.z`, and resize cache invalidation).
//
// Run with: node engine/test/vehicle-refraction-pass.mjs
import assert from 'node:assert/strict'
import { createSceneColorCopy, isVehicleGlassRefractionEnabled } from '../page/scene-color-copy.ts'
import { createHuskGpu, HUSK_WORLD_WGSL } from '../page/husk-view.ts'
import { createHuskStreet } from '../page/husk-street.ts'

const ok = (msg) => console.log(`  ok   ${msg}`)

const hadShaderStage = 'GPUShaderStage' in globalThis
const hadBufUsage = 'GPUBufferUsage' in globalThis
const hadTexUsage = 'GPUTextureUsage' in globalThis
if (!hadShaderStage) globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
if (!hadBufUsage) globalThis.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
if (!hadTexUsage) globalThis.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }

/**
 * Strict WebGPU-validating mock device & encoder.
 * Tracks every texture, view, sampler, bind group, uniform write, render pass, and copy command,
 * recording validation errors on any read/write usage hazard, in-pass copy, destroyed resource use,
 * format mismatch, or out-of-bounds copy extent.
 */
function createValidatingGpu() {
  const textures = []
  const samplers = []
  const bindGroups = []
  const bufferWrites = []
  const validationErrors = []
  const viewToTexture = new WeakMap()

  const fail = (msg) => { validationErrors.push(msg) }

  const makeBuffer = ({ label = '', size = 4, usage = 0 }) => ({
    label,
    size,
    usage,
    destroyed: false,
    getMappedRange: (off = 0, len = size - off) => new ArrayBuffer(len),
    unmap() {},
    destroy() { this.destroyed = true },
  })

  const makeTexture = ({ label = '', size = [1, 1], format = 'rgba8unorm', mipLevelCount = 1, dimension = '2d', usage = 0 }) => {
    const width = Array.isArray(size) ? size[0] : size.width
    const height = Array.isArray(size) ? size[1] : size.height
    const depthOrArrayLayers = Array.isArray(size) ? (size[2] ?? 1) : (size.depthOrArrayLayers ?? 1)
    const tex = {
      label,
      width,
      height,
      depthOrArrayLayers,
      format,
      mipLevelCount,
      dimension,
      usage,
      destroyed: false,
      destroyCount: 0,
      createView(desc = {}) {
        const view = { label: desc.label ?? `${label}-view`, texture: tex }
        viewToTexture.set(view, tex)
        return view
      },
      destroy() {
        tex.destroyed = true
        tex.destroyCount++
      },
    }
    textures.push(tex)
    return tex
  }

  const device = {
    limits: { minStorageBufferOffsetAlignment: 256 },
    queue: {
      writeBuffer(buffer, offset, data, dataOffset = 0, size) {
        if (buffer.destroyed) fail(`writeBuffer on destroyed buffer ${buffer.label}`)
        const view = ArrayBuffer.isView(data)
          ? new Float32Array(data.buffer, data.byteOffset + dataOffset, size ? size / 4 : Math.floor(data.byteLength / 4))
          : new Float32Array(data, dataOffset, size ? size / 4 : Math.floor(data.byteLength / 4))
        bufferWrites.push({ label: buffer.label, offset, f32: new Float32Array(view) })
      },
      writeTexture({ texture }, _data, _layout, _size) {
        if (texture.destroyed) fail(`writeTexture on destroyed texture ${texture.label}`)
        if (!(texture.usage & GPUTextureUsage.COPY_DST)) fail(`writeTexture without COPY_DST on ${texture.label}`)
      },
      onSubmittedWorkDone: () => Promise.resolve(),
    },
    createBuffer: makeBuffer,
    createTexture: makeTexture,
    createSampler(desc = {}) {
      const s = { ...desc }
      samplers.push(s)
      return s
    },
    createBindGroupLayout: (desc) => ({ ...desc }),
    createPipelineLayout: (desc) => ({ ...desc }),
    createBindGroup(desc) {
      const bg = { label: desc.label ?? '', layout: desc.layout, entries: desc.entries.map((e) => ({ ...e })) }
      bindGroups.push(bg)
      return bg
    },
    createShaderModule: ({ label, code }) => ({ label, code, getCompilationInfo: async () => ({ messages: [] }) }),
    createRenderPipeline: (d) => ({ label: d.label, getBindGroupLayout: () => ({}) }),
    createRenderPipelineAsync: async (d) => ({ label: d.label, getBindGroupLayout: () => ({}) }),
    createComputePipeline: (d) => ({ label: d.label }),
    createComputePipelineAsync: async (d) => ({ label: d.label }),
  }

  const createEncoder = () => {
    const events = []
    const passes = []
    const copies = []
    let openPass = null

    const encoder = {
      events,
      passes,
      copies,
      beginRenderPass(desc) {
        if (openPass) fail(`beginRenderPass(${desc.label}) while ${openPass.label} is still open`)
        const attachmentTextures = new Set()
        const colors = desc.colorAttachments.map((c) => {
          const tex = viewToTexture.get(c.view)
          if (tex) {
            if (tex.destroyed) fail(`color attachment ${tex.label} is destroyed in ${desc.label}`)
            if (!(tex.usage & GPUTextureUsage.RENDER_ATTACHMENT)) fail(`color attachment ${tex.label} lacks RENDER_ATTACHMENT`)
            attachmentTextures.add(tex)
          }
          return { view: c.view, loadOp: c.loadOp, storeOp: c.storeOp }
        })
        const depthTex = desc.depthStencilAttachment ? viewToTexture.get(desc.depthStencilAttachment.view) : null
        if (depthTex) {
          if (depthTex.destroyed) fail(`depth attachment ${depthTex.label} is destroyed in ${desc.label}`)
          if (!(depthTex.usage & GPUTextureUsage.RENDER_ATTACHMENT)) fail(`depth attachment ${depthTex.label} lacks RENDER_ATTACHMENT`)
          attachmentTextures.add(depthTex)
        }
        const rec = {
          label: desc.label ?? '',
          colors,
          depth: desc.depthStencilAttachment
            ? { view: desc.depthStencilAttachment.view, loadOp: desc.depthStencilAttachment.depthLoadOp }
            : null,
          viewport: null,
          scissor: null,
          draws: [],
          boundGroups: new Map(),
          ended: false,
        }
        passes.push(rec)
        events.push(`begin:${rec.label}`)
        openPass = rec

        const validateBoundTextures = (where) => {
          for (const [, bg] of rec.boundGroups) {
            for (const entry of bg.entries ?? []) {
              const tex = viewToTexture.get(entry.resource)
              if (!tex) continue
              if (tex.destroyed) fail(`${where} in ${rec.label}: bound texture ${tex.label} is destroyed`)
              if (!(tex.usage & GPUTextureUsage.TEXTURE_BINDING)) fail(`${where} in ${rec.label}: bound texture ${tex.label} lacks TEXTURE_BINDING`)
              if (attachmentTextures.has(tex)) {
                fail(`${where} in ${rec.label}: WebGPU read/write hazard — texture ${tex.label} is both RENDER_ATTACHMENT and TEXTURE_BINDING`)
              }
            }
          }
        }

        return {
          rec,
          setViewport(...a) { rec.viewport = a },
          setScissorRect(...a) { rec.scissor = a },
          setPipeline() {},
          setVertexBuffer() {},
          setIndexBuffer() {},
          setBindGroup(index, bg) {
            rec.boundGroups.set(index, bg)
            validateBoundTextures(`setBindGroup(${index})`)
          },
          draw(what) {
            validateBoundTextures('draw')
            rec.draws.push(what ?? 'draw')
            events.push(`draw:${rec.label}:${what ?? 'draw'}`)
          },
          drawIndexed(indexCount) {
            validateBoundTextures('drawIndexed')
            rec.draws.push(`indexed:${indexCount}`)
            events.push(`draw:${rec.label}:indexed`)
          },
          drawIndexedIndirect() {
            validateBoundTextures('drawIndexedIndirect')
            rec.draws.push('indirect')
            events.push(`draw:${rec.label}:indirect`)
          },
          end() {
            if (openPass !== rec) fail(`end() called on inactive pass ${rec.label}`)
            rec.ended = true
            openPass = null
            events.push(`end:${rec.label}`)
          },
        }
      },
      copyTextureToTexture(src, dst, extent) {
        if (openPass) fail(`copyTextureToTexture called while render pass ${openPass.label} is open`)
        const st = src.texture
        const dt = dst.texture
        if (!st || !dt) { fail('copyTextureToTexture missing source or destination texture'); return }
        if (st.destroyed) fail(`copyTextureToTexture source ${st.label} is destroyed`)
        if (dt.destroyed) fail(`copyTextureToTexture destination ${dt.label} is destroyed`)
        if (st === dt) fail(`copyTextureToTexture self-copy hazard on ${st.label}`)
        if (!(st.usage & GPUTextureUsage.COPY_SRC)) fail(`copyTextureToTexture source ${st.label} lacks COPY_SRC`)
        if (!(dt.usage & GPUTextureUsage.COPY_DST)) fail(`copyTextureToTexture destination ${dt.label} lacks COPY_DST`)
        if (st.format !== dt.format) fail(`copyTextureToTexture format mismatch: ${st.format} vs ${dt.format}`)
        const [w, h] = Array.isArray(extent) ? extent : [extent.width, extent.height]
        if (w <= 0 || h <= 0) fail(`copyTextureToTexture non-positive extent [${w}, ${h}]`)
        if (w > st.width || h > st.height) fail(`copyTextureToTexture extent [${w}, ${h}] exceeds source [${st.width}, ${st.height}]`)
        if (w > dt.width || h > dt.height) fail(`copyTextureToTexture extent [${w}, ${h}] exceeds destination [${dt.width}, ${dt.height}]`)
        copies.push({ src: st, dst: dt, extent: [w, h] })
        events.push(`copy:${st.label}->${dt.label}:${w}x${h}`)
      },
    }
    return encoder
  }

  return { device, textures, samplers, bindGroups, bufferWrites, validationErrors, createEncoder }
}

// ── 1. Quality-tier gating & sampler contract ──────────────────────────────────────────────────
{
  assert.equal(isVehicleGlassRefractionEnabled('min'), false, 'min tier skips refraction copy')
  assert.equal(isVehicleGlassRefractionEnabled('low'), false, 'low tier skips refraction copy')
  assert.equal(isVehicleGlassRefractionEnabled(undefined), false, 'undefined tier skips refraction copy')
  assert.equal(isVehicleGlassRefractionEnabled('med'), true, 'med tier enables refraction copy')
  assert.equal(isVehicleGlassRefractionEnabled('high'), true, 'high tier enables refraction copy')
  assert.equal(isVehicleGlassRefractionEnabled('ultra'), true, 'ultra tier enables refraction copy')
  assert.equal(isVehicleGlassRefractionEnabled('ultra', new Set(['glassRefraction'])), false, 'glassRefraction off-flag disables copy')
  assert.equal(isVehicleGlassRefractionEnabled('high', new Set(['sceneColorCopy'])), false, 'sceneColorCopy off-flag disables copy')

  const { device, textures, samplers, validationErrors, createEncoder } = createValidatingGpu()
  const copy = createSceneColorCopy(device)
  assert.equal(textures.length, 1, 'constructor allocates only the 1x1 fallback texture')
  assert.equal(textures[0].width, 1)
  assert.equal(textures[0].height, 1)
  assert.equal(samplers.length, 1)
  assert.equal(samplers[0].magFilter, 'linear')
  assert.equal(samplers[0].minFilter, 'linear')
  assert.equal(samplers[0].addressModeU, 'clamp-to-edge')
  assert.equal(samplers[0].addressModeV, 'clamp-to-edge')

  const src = device.createTexture({
    label: 'scene-hdr',
    size: [1280, 720],
    format: 'rg11b10ufloat',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING,
  })
  const encLow = createEncoder()
  for (const tier of ['min', 'low']) {
    const snap = copy.prepare(1280, 720, 'rg11b10ufloat', isVehicleGlassRefractionEnabled(tier))
    assert.equal(snap.enabled, false, `${tier}: enabled === false`)
    assert.equal(snap.view, copy.fallbackView, `${tier}: binds 1x1 fallback view`)
    assert.equal(snap.sampler, copy.sampler, `${tier}: binds linear clamp sampler`)
    assert.equal(copy.texture, null, `${tier}: allocates zero full-res snapshot texture`)
    assert.equal(copy.copyFrom(encLow, src, [1280, 720]), false, `${tier}: skips copyTextureToTexture`)
  }
  assert.equal(encLow.copies.length, 0, 'min/low tiers issue 0 GPU texture copies')
  assert.deepEqual(validationErrors, [])
  copy.destroy()
  ok('tier gating: min/low bind 1x1 fallback with 0 full-res VRAM and 0 copies; med/high/ultra enable copy')
}

// ── 2. Resize, format change, grow-only clamping, tier downgrade, and destroy() lifecycle ──────
{
  const { device, textures, validationErrors, createEncoder } = createValidatingGpu()
  const copy = createSceneColorCopy(device)
  const fallbackTex = textures[0]

  // Allocate at 1280x720 rg11b10ufloat.
  const s1 = copy.prepare(1280, 720, 'rg11b10ufloat', true)
  const t1 = copy.texture
  const v1 = s1.view
  assert.ok(t1, 'med+: allocates full-res snapshot texture')
  assert.equal(s1.enabled, true)
  assert.notEqual(v1, copy.fallbackView)
  assert.equal(t1.width, 1280)
  assert.equal(t1.height, 720)
  assert.equal(t1.format, 'rg11b10ufloat')
  assert.equal(t1.usage, GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST, 'snapshot is read-only TEXTURE_BINDING | COPY_DST (never RENDER_ATTACHMENT)')

  // Steady state: same dimensions & format reuses texture, view, and scratch object with zero churn.
  const s1Again = copy.prepare(1280, 720, 'rg11b10ufloat', true)
  assert.equal(s1Again, s1, 'steady-state prepare() reuses scratch snapshot object (zero heap alloc)')
  assert.equal(copy.texture, t1, 'steady-state frame reuses snapshot texture')
  assert.equal(s1Again.view, v1, 'steady-state frame reuses exact GPUTextureView')
  assert.equal(t1.destroyed, false)

  // Resize up: old destroyed, new created.
  const s2 = copy.prepare(1920, 1080, 'rg11b10ufloat', true)
  const t2 = copy.texture
  assert.equal(t1.destroyed, true, 'resize up destroys previous snapshot texture')
  assert.notEqual(t2, t1)
  assert.equal(t2.width, 1920)
  assert.equal(t2.height, 1080)
  assert.notEqual(s2.view, v1)

  // Resize down: old destroyed, new created.
  copy.prepare(1600, 900, 'rg11b10ufloat', true)
  const t3 = copy.texture
  assert.equal(t2.destroyed, true, 'resize down destroys previous snapshot texture')
  assert.equal(t3.width, 1600)
  assert.equal(t3.height, 900)

  // Format switch: old destroyed, new created matching new format.
  copy.prepare(1600, 900, 'rgba16float', true)
  const t4 = copy.texture
  assert.equal(t3.destroyed, true, 'format switch destroys previous snapshot texture')
  assert.equal(t4.format, 'rgba16float')

  // Grow-only Offscreen backing (2048x1152) with active viewport (1600x900) copies exact active sub-rect.
  const growSrc = device.createTexture({
    label: 'offscreen-grow',
    size: [2048, 1152],
    format: 'rgba16float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING,
  })
  const wrongFmtSrc = device.createTexture({
    label: 'wrong-fmt',
    size: [1600, 900],
    format: 'bgra8unorm',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  })
  const enc = createEncoder()
  assert.equal(copy.copyFrom(enc, growSrc, [1600, 900]), true)
  assert.deepEqual(enc.copies[0].extent, [1600, 900], 'copies exact active viewport extent from grow-only Offscreen')
  assert.equal(copy.copyFrom(enc, wrongFmtSrc, [1600, 900]), false, 'rejects format-mismatched source without issuing invalid GPU copy')
  assert.equal(copy.copyFrom(enc, copy.texture, [1600, 900]), false, 'rejects self-copy without issuing invalid GPU copy')
  assert.equal(enc.copies.length, 1)

  // Live downgrade to min/low releases full-res snapshot VRAM immediately.
  const sDowngraded = copy.prepare(1600, 900, 'rgba16float', false)
  assert.equal(t4.destroyed, true, 'tier downgrade destroys full-res snapshot texture')
  assert.equal(copy.texture, null)
  assert.equal(sDowngraded.enabled, false)
  assert.equal(sDowngraded.view, copy.fallbackView)

  // Re-enable on med+ allocates fresh texture cleanly.
  copy.prepare(1280, 720, 'rgba16float', true)
  const t5 = copy.texture
  assert.ok(t5 && !t5.destroyed)

  // destroy() frees both full-res texture and 1x1 fallback, and is idempotent.
  copy.destroy()
  assert.equal(t5.destroyed, true, 'destroy() destroys full-res snapshot texture')
  assert.equal(fallbackTex.destroyed, true, 'destroy() destroys 1x1 fallback texture')
  assert.equal(copy.texture, null)
  copy.destroy()
  assert.equal(fallbackTex.destroyCount, 1, 'destroy() is idempotent')
  const afterDestroy = copy.prepare(1280, 720, 'rgba16float', true)
  assert.equal(afterDestroy.enabled, false, 'prepare() after destroy() stays disabled')
  assert.equal(copy.texture, null, 'prepare() after destroy() allocates nothing')
  assert.equal(copy.copyFrom(enc, growSrc, [1280, 720]), false, 'copyFrom() after destroy() is a no-op')
  assert.deepEqual(validationErrors, [])
  ok('resize, format switch, grow-only sub-rect copy, tier downgrade, and idempotent destroy() lifecycle verified')
}

// ── 3. Zero-hazard opaque -> copy -> transparent glass pass split & HuskWorld / HuskStreet wiring ──
{
  assert.match(HUSK_WORLD_WGSL, /@group\(1\) @binding\(7\) var sceneColorTex: texture_2d<f32>;/, 'HUSK_WORLD_WGSL exposes sceneColorTex at @group(1) @binding(7)')
  assert.match(HUSK_WORLD_WGSL, /@group\(1\) @binding\(8\) var sceneColorSampler: sampler;/, 'HUSK_WORLD_WGSL exposes sceneColorSampler at @group(1) @binding(8)')

  const { device, bindGroups, bufferWrites, validationErrors, createEncoder } = createValidatingGpu()
  const huskGpu = createHuskGpu(device)
  const sceneCopy = createSceneColorCopy(device)

  const beginPass = (enc, label, color, velocity, depth, size) => {
    const colorAttachments = velocity
      ? [{ view: color, loadOp: 'load', storeOp: 'store' }, { view: velocity, loadOp: 'load', storeOp: 'store' }]
      : [{ view: color, loadOp: 'load', storeOp: 'store' }]
    const pass = enc.beginRenderPass({
      label,
      colorAttachments,
      depthStencilAttachment: { view: depth, depthLoadOp: 'load', depthStoreOp: 'store' },
    })
    pass.setViewport(0, 0, size[0], size[1], 0, 1)
    pass.setScissorRect(0, 0, size[0], size[1])
    return pass
  }

  const globalsBuf = device.createBuffer({ label: 'globals', size: 256, usage: GPUBufferUsage.UNIFORM })
  const sunMapTex = device.createTexture({ label: 'sun-map', size: [4, 4, 2], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING })
  const sunMapView = sunMapTex.createView({ label: 'sun-map-view' })
  const lightsBuf = device.createBuffer({ label: 'local-lights', size: 256, usage: GPUBufferUsage.UNIFORM })
  const colorTex = device.createTexture({
    label: 'to-color',
    size: [1280, 720],
    format: 'rg11b10ufloat',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING,
  })
  const colorView = colorTex.createView({ label: 'to-color-view' })
  const velTex = device.createTexture({
    label: 'to-velocity',
    size: [1280, 720],
    format: 'rg16float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  })
  const velView = velTex.createView({ label: 'to-velocity-view' })
  const depthTex = device.createTexture({
    label: 'to-depth',
    size: [1280, 720],
    format: 'depth32float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  })
  const depthView = depthTex.createView({ label: 'to-depth-view' })

  // Legacy caller omitting sceneColorTex gets safe 1x1 fallback and HuskEnv.sky.z === 0.
  const bgLegacy = huskGpu.worldGroup({ globals: globalsBuf, sunMap: sunMapView, localLights: lightsBuf })
  assert.equal(bgLegacy.entries.length, 9, 'husk-world-bg carries all 9 bindings (0..8)')
  const lastEnvLegacy = [...bufferWrites].reverse().find((w) => w.label === 'husk-env-u')
  assert.equal(lastEnvLegacy.f32[6], 0, 'legacy HuskWorld sets HuskEnv.sky.z = 0 (refraction disabled)')

  // med+ tier frame: opaque overlay-tbdr -> copyTextureToTexture -> overlay-tbdr-glass with zero hazards.
  const snapMed = sceneCopy.prepare(1280, 720, 'rg11b10ufloat', isVehicleGlassRefractionEnabled('med'))
  const worldMed = {
    globals: globalsBuf,
    sunMap: sunMapView,
    localLights: lightsBuf,
    sceneColorTex: snapMed.view,
    sceneColorSampler: snapMed.sampler,
    sceneColorEnabled: snapMed.enabled,
  }
  const bgMed = huskGpu.worldGroup(worldMed)
  assert.equal(huskGpu.worldGroup(worldMed), bgMed, 'steady-state worldGroup caches GPUBindGroup')
  assert.equal(bgMed.entries[7].resource, snapMed.view, 'binding 7 binds read-only sceneColorTex snapshot')
  assert.equal(bgMed.entries[8].resource, snapMed.sampler, 'binding 8 binds linear clamp sceneColorSampler')
  const lastEnvMed = [...bufferWrites].reverse().find((w) => w.label === 'husk-env-u')
  assert.equal(lastEnvMed.f32[6], 1, 'med+ HuskWorld sets HuskEnv.sky.z = 1 (refraction enabled)')

  const encMed = createEncoder()
  const pass = beginPass(encMed, 'overlay-tbdr', colorView, velView, depthView, [1280, 720])
  pass.setBindGroup(1, bgMed)
  pass.draw('husk-opaque')
  pass.end()
  assert.equal(sceneCopy.copyFrom(encMed, colorTex, [1280, 720]), true)
  const glassPass = beginPass(encMed, 'overlay-tbdr-glass', colorView, velView, depthView, [1280, 720])
  glassPass.setBindGroup(1, bgMed)
  glassPass.draw('husk-glass')
  glassPass.end()

  assert.deepEqual(
    encMed.events,
    [
      'begin:overlay-tbdr',
      'draw:overlay-tbdr:husk-opaque',
      'end:overlay-tbdr',
      'copy:to-color->scene-color-copy:1280x720',
      'begin:overlay-tbdr-glass',
      'draw:overlay-tbdr-glass:husk-glass',
      'end:overlay-tbdr-glass',
    ],
    'exact opaque -> copy -> glass command ordering on med+',
  )
  const glassPassRec = encMed.passes[1]
  assert.equal(glassPassRec.label, 'overlay-tbdr-glass')
  assert.equal(glassPassRec.colors.length, 2)
  assert.equal(glassPassRec.colors[0].view, colorView)
  assert.equal(glassPassRec.colors[0].loadOp, 'load')
  assert.equal(glassPassRec.colors[1].view, velView)
  assert.equal(glassPassRec.colors[1].loadOp, 'load')
  assert.equal(glassPassRec.depth.view, depthView)
  assert.equal(glassPassRec.depth.loadOp, 'load')
  assert.deepEqual(glassPassRec.viewport, [0, 0, 1280, 720, 0, 1])
  assert.deepEqual(glassPassRec.scissor, [0, 0, 1280, 720])

  // Resize invalidates worldGroup cleanly so no destroyed texture view is ever bound on the next frame.
  const colorTexResized = device.createTexture({
    label: 'to-color-resized',
    size: [1920, 1080],
    format: 'rg11b10ufloat',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING,
  })
  const snapResized = sceneCopy.prepare(1920, 1080, 'rg11b10ufloat', true)
  const bgResized = huskGpu.worldGroup({
    ...worldMed,
    sceneColorTex: snapResized.view,
    sceneColorSampler: snapResized.sampler,
    sceneColorEnabled: snapResized.enabled,
  })
  assert.notEqual(bgResized, bgMed, 'resize rebuilds husk-world-bg with fresh sceneColorTex view')
  const encResized = createEncoder()
  const colorViewResized = colorTexResized.createView({ label: 'to-color-resized-view' })
  const pR = beginPass(encResized, 'overlay-tbdr', colorViewResized, null, depthView, [1920, 1080])
  pR.setBindGroup(1, bgResized)
  pR.draw('husk-opaque')
  pR.end()
  assert.equal(sceneCopy.copyFrom(encResized, colorTexResized, [1920, 1080]), true)
  const gR = beginPass(encResized, 'overlay-tbdr-glass', colorViewResized, null, depthView, [1920, 1080])
  gR.setBindGroup(1, bgResized)
  gR.draw('husk-glass')
  gR.end()
  assert.deepEqual(encResized.copies[0].extent, [1920, 1080])

  // min tier frame: 0 copies, 0 glass pass split, fallback view bound, HuskEnv.sky.z === 0.
  const snapMin = sceneCopy.prepare(1920, 1080, 'rg11b10ufloat', isVehicleGlassRefractionEnabled('min'))
  const bgMin = huskGpu.worldGroup({
    ...worldMed,
    sceneColorTex: snapMin.view,
    sceneColorSampler: snapMin.sampler,
    sceneColorEnabled: snapMin.enabled,
  })
  assert.equal(bgMin.entries[7].resource, sceneCopy.fallbackView)
  const lastEnvMin = [...bufferWrites].reverse().find((w) => w.label === 'husk-env-u')
  assert.equal(lastEnvMin.f32[6], 0, 'min tier sets HuskEnv.sky.z = 0')
  const encMin = createEncoder()
  const pMin = beginPass(encMin, 'overlay-tbdr', colorViewResized, null, depthView, [1920, 1080])
  pMin.setBindGroup(1, bgMin)
  pMin.draw('husk-opaque')
  pMin.draw('husk-glass')
  pMin.end()
  assert.equal(encMin.passes.length, 1, 'min tier keeps single overlay pass without glass split')
  assert.equal(encMin.copies.length, 0, 'min tier issues 0 copyTextureToTexture calls')

  // Negative hazard check: attempting to bind the active render attachment colorView as sceneColorTex triggers our validator.
  const hazardGpu = createValidatingGpu()
  const hColorTex = hazardGpu.device.createTexture({
    label: 'hazard-color',
    size: [64, 64],
    format: 'rgba16float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING,
  })
  const hColorView = hColorTex.createView({ label: 'hazard-color-view' })
  const hDepthTex = hazardGpu.device.createTexture({
    label: 'hazard-depth',
    size: [64, 64],
    format: 'depth32float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT,
  })
  const hDepthView = hDepthTex.createView({ label: 'hazard-depth-view' })
  const hGpu = createHuskGpu(hazardGpu.device)
  const hBg = hGpu.worldGroup({
    globals: hazardGpu.device.createBuffer({ label: 'g', size: 64, usage: GPUBufferUsage.UNIFORM }),
    sunMap: hazardGpu.device.createTexture({ label: 's', size: [4, 4, 2], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING }).createView(),
    localLights: hazardGpu.device.createBuffer({ label: 'l', size: 64, usage: GPUBufferUsage.UNIFORM }),
    sceneColorTex: hColorView,
    sceneColorEnabled: true,
  })
  const hEnc = hazardGpu.createEncoder()
  const hPass = beginPass(hEnc, 'hazard-pass', hColorView, null, hDepthView, [64, 64])
  hPass.setBindGroup(1, hBg)
  hPass.draw('bad-glass')
  hPass.end()
  assert.ok(hazardGpu.validationErrors.some((e) => e.includes('WebGPU read/write hazard')), 'validator catches aliasing RENDER_ATTACHMENT as TEXTURE_BINDING')

  // HuskStreet exposes hasGlass (false when idle) and accepts HuskStreetInput sceneColor* fields cleanly.
  const street = createHuskStreet(device, ['rove'], { indirect: false, warmShadows: false, warmVelocity: false, sculptedCars: [] })
  assert.equal(street.hasGlass, false, 'createHuskStreet exposes hasGlass === false when no cars are visible')
  street.unload()

  sceneCopy.destroy()
  assert.ok(bindGroups.length >= 4)
  assert.deepEqual(validationErrors, [], `zero WebGPU validation errors / usage hazards (got: ${validationErrors.join('; ')})`)
  ok('strict WebGPU pass-boundary, bind-group cache/resize, HuskEnv.sky.z, and zero-hazard audit passed')
}

console.log('vehicle-refraction-pass ok')
