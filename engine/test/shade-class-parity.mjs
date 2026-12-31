// WS1 slice S7b (#2646): 5-bucket disjoint tiled indirect class drawing parity & monolith fallback verification.
//
//   node engine/test/shade-class-parity.mjs              # CPU-only contract & NDC coverage checks (runs under --no-draw)
//   node engine/test/shade-class-parity.mjs --gpu        # CPU checks + live headless Chrome WebGPU pixel parity (day/night/rain/non-mod-16/dynamic-res)
//   node engine/test/shade-class-parity.mjs --sf         # CPU checks + live SF Clay St pixel parity on a built SF release (--dist <dir>)
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  COUNT, HEAT, MIRRORS, PICK, PLAIN, SHADE_CLASS_OFF as CONFIG_CLASS_OFF, SHADOWS, TILE_LISTS_OFF, UNDER,
} from '../page/march/config.ts'
import { SHADE_CLASS_OFF as MARCH_CLASS_OFF, marcher } from '../page/march.ts'
import {
  CLASS_ALL, CLASS_CLEAR, CLASS_GROUND, CLASS_SKY, CLASS_SOFT, CLASS_WALL,
} from '../page/march-shade/shade-class.ts'
import {
  SHADE_CLASS_OFF, SHADE_TILE_ARGS_BYTES, SHADE_TILE_ARGS_STRIDE_BYTES, SHADE_TILE_BUCKET_NAMES,
  SHADE_TILE_BUCKETS, SHADE_TILE_SIZE, SHADE_TILE_SPAN_MAX_ROWS, classifyShadeTiles16, coalesceShadeTileSpans,
  shadeTileGrid, shadeTileSpanNdcQuad, unpackShadeTileSpan,
} from '../page/march-shade/tile-lists.ts'
import { initPipelineRegistry, markLoaderDismissed } from '../page/pipeline-registry.ts'

// Minimal WebGPU bitmask polyfills for headless Node stub execution.
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUBufferUsage ??= {
  MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512,
}
globalThis.GPUTextureUsage ??= {
  COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16,
}
globalThis.GPUMapMode ??= { READ: 1, WRITE: 2 }

function makeStubDevice({ holdTiled = false } = {}) {
  const buffers = []
  const bindGroups = []
  const renderPasses = []
  const heldTiled = []
  const device = {
    features: new Set(['shader-f16']),
    limits: {
      maxStorageBuffersPerShaderStage: 8,
      maxStorageTexturesPerShaderStage: 4,
      maxUniformBuffersPerShaderStage: 12,
      maxSampledTexturesPerShaderStage: 16,
    },
    addEventListener() {},
    removeEventListener() {},
    createShaderModule(desc) {
      return {
        label: desc?.label ?? '',
        code: desc?.code ?? '',
        getCompilationInfo: async () => ({ messages: [] }),
      }
    },
    createBindGroupLayout(desc) { return { label: desc?.label ?? '', entries: desc?.entries ?? [] } },
    createPipelineLayout(desc) { return { label: desc?.label ?? '', bindGroupLayouts: desc?.bindGroupLayouts ?? [] } },
    createBindGroup(desc) {
      const bg = { label: desc?.label ?? '', layout: desc?.layout, entries: desc?.entries ?? [] }
      bindGroups.push(bg)
      return bg
    },
    createBuffer(desc) {
      const size = desc?.size ?? 0
      const raw = new ArrayBuffer(size)
      const buf = {
        label: desc?.label ?? '',
        size,
        usage: desc?.usage ?? 0,
        destroyed: false,
        getMappedRange: () => raw,
        unmap() {},
        mapAsync: async () => {},
        destroy() { this.destroyed = true },
      }
      buffers.push(buf)
      return buf
    },
    createTexture(desc) {
      const size = Array.isArray(desc.size) ? desc.size : [desc.size.width ?? 1, desc.size.height ?? 1]
      const tex = {
        label: desc?.label ?? '',
        width: size[0],
        height: size[1] ?? 1,
        format: desc.format,
        usage: desc.usage,
        destroyed: false,
        createView(v) { return { texture: tex, label: v?.label ?? desc?.label ?? '' } },
        destroy() { this.destroyed = true },
      }
      return tex
    },
    createSampler(desc) { return { label: desc?.label ?? '' } },
    createComputePipeline(desc) { return { label: desc?.label ?? '', desc, getBindGroupLayout: (i) => desc?.layout?.bindGroupLayouts?.[i] } },
    createComputePipelineAsync: async (desc) => ({ label: desc?.label ?? '', desc, getBindGroupLayout: (i) => desc?.layout?.bindGroupLayouts?.[i] }),
    createRenderPipeline(desc) {
      return { label: desc?.label ?? '', desc, sync: true, getBindGroupLayout: (i) => desc?.layout?.bindGroupLayouts?.[i] }
    },
    createRenderPipelineAsync(desc) {
      const pipe = { label: desc?.label ?? '', desc, sync: false, getBindGroupLayout: (i) => desc?.layout?.bindGroupLayouts?.[i] }
      if (holdTiled && desc?.vertex?.entryPoint === 'vsTile') {
        return new Promise((resolvePipe) => {
          heldTiled.push({
            label: pipe.label,
            bucket: desc.vertex.constants?.TILE_BUCKET,
            desc,
            pipe,
            resolve: () => resolvePipe(pipe),
          })
        })
      }
      return Promise.resolve(pipe)
    },
    createCommandEncoder(desc) {
      return {
        label: desc?.label ?? '',
        beginComputePass() {
          return {
            setPipeline() {},
            setBindGroup() {},
            dispatchWorkgroups() {},
            dispatchWorkgroupsIndirect() {},
            end() {},
          }
        },
        beginRenderPass(rdesc) {
          const rec = {
            label: rdesc?.label ?? '',
            colorAttachments: rdesc?.colorAttachments?.length ?? 0,
            pipelines: [],
            bindGroups: [],
            draws: [],
          }
          renderPasses.push(rec)
          let activePipe = null
          return {
            setPipeline(p) {
              activePipe = p
              rec.pipelines.push(p)
            },
            setBindGroup(slot, bg) {
              rec.bindGroups.push({ slot, bg })
            },
            setViewport() {},
            setScissorRect() {},
            setVertexBuffer() {},
            draw(vertexCount, instanceCount = 1) {
              rec.draws.push({ kind: 'draw', pipeline: activePipe, vertexCount, instanceCount })
            },
            drawIndirect(buf, offset) {
              rec.draws.push({ kind: 'drawIndirect', pipeline: activePipe, buf, offset })
            },
            end() {},
          }
        },
        copyBufferToBuffer() {},
        copyTextureToTexture() {},
        clearBuffer() {},
        finish() { return {} },
      }
    },
    queue: {
      writeBuffer() {},
      writeTexture() {},
      submit() {},
      onSubmittedWorkDone: async () => {},
    },
  }
  return { device, buffers, bindGroups, renderPasses, heldTiled }
}

function makeFakeWorld(device) {
  const level = { grid: [8, 4, 8], whole: { low: [0, 0, 0], high: [8, 4, 8] }, topOrigin: [0, 0, 0], unmade: 0, roof: 256, roofs: [256, 256, 256, 256] }
  return {
    stride: 512,
    levels: [level, { ...level }],
    options: { grid: [8, 4, 8], fine: 0, bricks: false, fineSun: false, surveyedWalls: false },
    poolBuffer: device.createBuffer({ label: 'world-pool', size: 1024, usage: GPUBufferUsage.STORAGE }),
    topBuffer: device.createBuffer({ label: 'world-top', size: 1024, usage: GPUBufferUsage.STORAGE }),
    sea: 0,
    flush() {},
  }
}

const sampleView = {
  eye: [120, 40, 120],
  forward: [0, 0, -1],
  right: [1, 0, 0],
  up: [0, 1, 0],
  tanHalf: 0.6,
}

function makeTarget(device, size = [320, 180], allocSize = size, format = 'rg11b10ufloat') {
  const colorTex = device.createTexture({ label: 'scene-color', size: allocSize, format, usage: GPUTextureUsage.RENDER_ATTACHMENT })
  const depthTex = device.createTexture({ label: 'scene-depth', size: allocSize, format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT })
  return { color: colorTex.createView(), depth: depthTex.createView(), size, allocSize, format }
}

// ── CPU Test 1: draw.ts 5-bucket indirect tiled draw & every monolith fallback path ──
async function testDrawDispatchAndFallbacks() {
  assert.equal(SHADE_CLASS_OFF, 'classShade')
  assert.equal(CONFIG_CLASS_OFF, SHADE_CLASS_OFF)
  assert.equal(MARCH_CLASS_OFF, SHADE_CLASS_OFF)

  // 1a. Warmup -> active 5x drawIndirect in 1 single render pass -> every fallback condition -> dynamic-res shrink.
  {
    const stub = makeStubDevice({ holdTiled: true })
    initPipelineRegistry(stub.device, { activeTier: 'high', mode: 'play', upgrades: true, maxConcurrentCompiles: 8, maxHeavyCompiles: 8 })
    const m = await marcher(stub.device, 'rg11b10ufloat', makeFakeWorld(stub.device), false, true, [853, 481], {
      deferNonCritical: true, bootMirrors: true, clusterExpected: true, restirExpected: false, gtao: true, gi: false,
      sparseVis: true, splitRefl: true, tileLists: true, fastShade: false, phone: false,
    })
    m.warmSecondary()
    await m.whenWarm()

    const drawFrame = (target, flags = SHADOWS | MIRRORS, t = 1, only = undefined, extra = undefined) => {
      const startPass = stub.renderPasses.length
      m.draw(stub.device.createCommandEncoder(), target, sampleView, flags, t, undefined, only, undefined, extra)
      return stub.renderPasses.slice(startPass).filter((p) => p.label === 'march-shade')
    }

    const target = makeTarget(stub.device, [320, 180])

    // While 0/5 tiled pipelines are ready -> monolith draw(3), shadeDrawn.tiled = false.
    let passes = drawFrame(target, SHADOWS | MIRRORS, 1)
    assert.equal(passes.length, 1, 'exactly 1 march-shade render pass')
    assert.equal(passes[0].draws.length, 1)
    assert.equal(passes[0].draws[0].kind, 'draw')
    assert.equal(passes[0].draws[0].vertexCount, 3)
    assert.equal(passes[0].draws[0].pipeline.desc.vertex.entryPoint, 'vs')
    assert.equal(m.shadeDrawn.tiled, false)
    assert.equal(m.tileListsRan, true)
    assert.ok(m.tileArgsBuf, 'tileArgsBuf allocated')
    assert.equal(m.tileArgsBuf.size, SHADE_TILE_ARGS_BYTES)
    assert.equal(
      m.tileArgsBuf.usage & (GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST),
      GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST,
      'tileArgsBuf has STORAGE | INDIRECT | COPY_DST',
    )

    // Resolve only 5 of 6 day buckets -> MUST STILL draw monolith (atomic 6/6 gate).
    const dayHeld = stub.heldTiled.filter((h) => h.desc.fragment.constants.NIGHT === 0)
    assert.equal(dayHeld.length, SHADE_TILE_BUCKETS)
    for (let b = 0; b < SHADE_TILE_BUCKETS - 1; b++) dayHeld.find((h) => h.bucket === b).resolve()
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(m.classPipelinesReady(m.shadeDrawn.key), null)
    passes = drawFrame(target, SHADOWS | MIRRORS, 2)
    assert.equal(passes.length, 1)
    assert.equal(passes[0].draws.length, 1)
    assert.equal(passes[0].draws[0].kind, 'draw')
    assert.equal(m.shadeDrawn.tiled, false, '4/5 ready stays on monolith')

    // Resolve bucket 4 -> 5/5 ready -> single render pass, 4 bind groups bound ONCE, 5x drawIndirect(tileArgsBuf, b * 16).
    for (const h of stub.heldTiled) h.resolve()
    await new Promise((r) => setTimeout(r, 15))
    const readyPipes = m.classPipelinesReady(m.shadeDrawn.key)
    assert.ok(readyPipes && readyPipes.length === SHADE_TILE_BUCKETS)

    passes = drawFrame(target, SHADOWS | MIRRORS, 3)
    assert.equal(passes.length, 1, 'ZERO extra render passes when tiled class draw activates')
    const p = passes[0]
    assert.deepEqual(p.bindGroups.map((b) => b.slot), [0, 1, 2, 3], 'bind groups 0, 1, 2, 3 bound ONCE inside the single render pass')
    assert.equal(
      p.bindGroups[0].bg.entries.find((e) => e.binding === 11)?.resource?.buffer,
      m.tileListsBuf,
      '@group(0) @binding(11) shadeTileLists binds the active tileListsBuf',
    )
    assert.equal(p.draws.length, SHADE_TILE_BUCKETS, '5 disjoint indirect draws')
    assert.equal(p.pipelines.length, SHADE_TILE_BUCKETS, 'setPipeline called once per bucket')
    for (let b = 0; b < SHADE_TILE_BUCKETS; b++) {
      assert.equal(p.draws[b].kind, 'drawIndirect', `bucket ${b} uses drawIndirect`)
      assert.equal(p.draws[b].pipeline, readyPipes[b], `bucket ${b} uses classPipes[${b}]`)
      assert.equal(p.draws[b].pipeline.desc.vertex.entryPoint, 'vsTile', `bucket ${b} uses vsTile`)
      assert.equal(p.draws[b].pipeline.desc.vertex.constants.TILE_BUCKET, b)
      assert.equal(p.draws[b].buf, m.tileArgsBuf, `bucket ${b} reads tileArgsBuf`)
      assert.equal(p.draws[b].offset, b * SHADE_TILE_ARGS_STRIDE_BYTES, `bucket ${b} offset is ${b * 16}`)
    }
    assert.equal(m.shadeDrawn.tiled, true, 'shadeDrawn.tiled is true when tiled draw ran')
    assert.equal(m.shadeDrawn.wanted, true)

    // Fallback 1: off.has('classShade') -> monolith draw(3), tile lists still ran, shadeDrawn.tiled = false.
    m.ablate = new Set([SHADE_CLASS_OFF])
    passes = drawFrame(target, SHADOWS | MIRRORS, 4)
    assert.equal(passes.length, 1)
    assert.equal(passes[0].draws.length, 1)
    assert.equal(passes[0].draws[0].kind, 'draw')
    assert.equal(passes[0].draws[0].vertexCount, 3)
    assert.equal(m.tileListsRan, true, 'classShade ablation keeps tile-list emission active')
    assert.equal(m.shadeDrawn.tiled, false)
    m.ablate = null

    // Fallback 2: off.has('tileListsOff') -> monolith draw(3), tileListsRan = false, shadeDrawn.tiled = false.
    m.ablate = new Set([TILE_LISTS_OFF])
    passes = drawFrame(target, SHADOWS | MIRRORS, 5)
    assert.equal(passes.length, 1)
    assert.equal(passes[0].draws[0].kind, 'draw')
    assert.equal(m.tileListsRan, false)
    assert.equal(m.shadeDrawn.tiled, false)
    m.ablate = null

    // Fallback 3: m.tileLists = false -> monolith draw(3).
    m.tileLists = false
    passes = drawFrame(target, SHADOWS | MIRRORS, 6)
    assert.equal(passes[0].draws[0].kind, 'draw')
    assert.equal(m.shadeDrawn.tiled, false)
    m.tileLists = true

    // Fallback 4: off.has('shade') -> 0 draws (neither draw nor drawIndirect), shadeDrawn.tiled = false.
    m.ablate = new Set(['shade'])
    passes = drawFrame(target, SHADOWS | MIRRORS, 7)
    assert.equal(passes.length, 1)
    assert.equal(passes[0].draws.length, 0, 'ablate shade emits 0 draws')
    assert.equal(m.shadeDrawn.tiled, false)
    m.ablate = null

    // Fallback 5: underwater (UNDER flag and m.under) -> monolith draw(3), shadeDrawn.tiled = false.
    passes = drawFrame(target, SHADOWS | UNDER, 8)
    assert.equal(passes[0].draws.length, 1)
    assert.equal(passes[0].draws[0].kind, 'draw')
    assert.equal(m.shadeDrawn.tiled, false)
    m.under = true
    passes = drawFrame(target, SHADOWS | MIRRORS, 9)
    assert.equal(passes[0].draws[0].kind, 'draw')
    assert.equal(m.shadeDrawn.tiled, false)
    m.under = false

    // Fallback 6: scissor sub-rect `only` -> monolith draw(3).
    passes = drawFrame(target, SHADOWS | MIRRORS, 10, [16, 16, 128, 96])
    assert.equal(passes[0].draws.length, 1)
    assert.equal(passes[0].draws[0].kind, 'draw')
    assert.equal(m.shadeDrawn.tiled, false)

    // Fallback 7: debug flags (HEAT, PLAIN) -> monolith draw(3).
    for (const dbgFlag of [HEAT, PLAIN]) {
      passes = drawFrame(target, SHADOWS | dbgFlag, 11)
      assert.equal(passes[0].draws.length, 1)
      assert.equal(passes[0].draws[0].kind, 'draw')
      assert.equal(m.shadeDrawn.tiled, false)
    }

    // Re-confirm tiled draw returns cleanly, then check readback (PICK / COUNT) uses monolith WITHOUT clobbering shadeDrawn.tiled!
    passes = drawFrame(target, SHADOWS | MIRRORS, 12)
    assert.equal(passes[0].draws.length, SHADE_TILE_BUCKETS)
    assert.equal(m.shadeDrawn.tiled, true)
    for (const rbFlag of [PICK, COUNT]) {
      passes = drawFrame(makeTarget(stub.device, [1, 1], [1, 1], 'rgba8unorm'), rbFlag, 13)
      assert.equal(passes[0].draws.length, 1)
      assert.equal(passes[0].draws[0].kind, 'draw')
      assert.equal(m.shadeDrawn.tiled, true, `readback flag ${rbFlag} preserves interactive shadeDrawn.tiled`)
    }

    // Fallback 8: dynamic-res shrink inside grow-only tileListsBuf stays tiled with exact updated tileGrid and 0 reallocs.
    const bigTarget = makeTarget(stub.device, [853, 481], [853, 481])
    passes = drawFrame(bigTarget, SHADOWS | MIRRORS, 14)
    assert.equal(passes[0].draws.length, SHADE_TILE_BUCKETS)
    assert.equal(m.shadeDrawn.tiled, true)
    assert.deepEqual(m.tileGrid, shadeTileGrid(853, 481))
    const grownListsBuf = m.tileListsBuf
    const shrunkTarget = makeTarget(stub.device, [645, 363], [853, 481])
    passes = drawFrame(shrunkTarget, SHADOWS | MIRRORS, 15)
    assert.equal(m.tileListsBuf, grownListsBuf, 'dynamic-res shrink reuses grow-only tileListsBuf')
    assert.deepEqual(m.tileGrid, shadeTileGrid(645, 363))
    assert.equal(passes[0].draws.length, SHADE_TILE_BUCKETS)
    assert.equal(m.shadeDrawn.tiled, true)

    // Fallback 8b: exotic >4K-tall viewport (tilesY > SHADE_TILE_SPAN_MAX_ROWS) skips span coalescer and falls back cleanly to monolith!
    const tallH = SHADE_TILE_SPAN_MAX_ROWS * SHADE_TILE_SIZE + SHADE_TILE_SIZE
    const tallTarget = makeTarget(stub.device, [320, tallH], [320, tallH])
    passes = drawFrame(tallTarget, SHADOWS | MIRRORS, 15.5)
    assert.equal(m.tileListsRan, false, `tilesY > ${SHADE_TILE_SPAN_MAX_ROWS} skips single-workgroup span coalescer`)
    assert.equal(passes[0].draws.length, 1)
    assert.equal(passes[0].draws[0].kind, 'draw')
    assert.equal(m.shadeDrawn.tiled, false, `tilesY > ${SHADE_TILE_SPAN_MAX_ROWS} falls back cleanly to monolith draw(3)`)

    // Fallback 9: splitRefl off with GI/ReSTIR off -> cs_surface skips -> tileListsRan = false -> monolith draw(3).
    m.splitRefl = false
    await m.whenWarm()
    passes = drawFrame(target, SHADOWS | MIRRORS, 16)
    assert.equal(m.tileListsRan, false)
    assert.equal(passes[0].draws.length, 1)
    assert.equal(passes[0].draws[0].kind, 'draw')
    assert.equal(m.shadeDrawn.tiled, false)
    m.splitRefl = true
    await m.whenWarm()

    // Fallback 10: Studio Podium (`podiumActive: true`) -> monolith draw(3).
    passes = drawFrame(target, SHADOWS | MIRRORS, 17, undefined, { podiumActive: true })
    assert.equal(passes[0].draws.length, 1)
    assert.equal(passes[0].draws[0].kind, 'draw')
    assert.equal(m.shadeDrawn.tiled, false)

    // Fallback 11: fastShade = true -> clears class pipelines and draws monolith draw(3).
    m.fastShade = true
    await m.whenWarm()
    passes = drawFrame(target, SHADOWS | MIRRORS, 18)
    assert.equal(passes[0].draws.length, 1)
    assert.equal(passes[0].draws[0].kind, 'draw')
    assert.equal(m.shadeDrawn.tiled, false)
    m.destroy()
  }

  // 1b. Half-Gbuf-only march-surface path (splitRefl off, GI active) runs cs_surface and activates 5-bucket tiled draw!
  {
    const stub = makeStubDevice({ holdTiled: false })
    initPipelineRegistry(stub.device, { activeTier: 'high', mode: 'play', upgrades: true, maxConcurrentCompiles: 8, maxHeavyCompiles: 8 })
    const m = await marcher(stub.device, 'rg11b10ufloat', makeFakeWorld(stub.device), false, false, [320, 180], {
      deferNonCritical: false, bootMirrors: false, gtao: false, gi: true, sparseVis: false, splitRefl: false, tileLists: true, fastShade: false, phone: false,
    })
    const giView = stub.device.createTexture({ label: 'mock-gi', size: [160, 90], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING }).createView()
    m.setExternalPasses({ gi: { lit: true, giView, inject() {}, traceAndDenoise: () => giView, reset() {}, destroy() {} } })
    await m.whenWarm()
    const target = makeTarget(stub.device, [320, 180])
    // Frame 1 triggers GI shade variant + upgrade class pipeline warming.
    m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS, 1, undefined, undefined, undefined, { giActive: true })
    await m.whenWarm()
    await new Promise((r) => setTimeout(r, 20))
    const startPass = stub.renderPasses.length
    m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS, 2, undefined, undefined, undefined, { giActive: true })
    const passes = stub.renderPasses.slice(startPass).filter((p) => p.label === 'march-shade')
    assert.equal(m.tileListsRan, true, 'march-surface emitted tile lists even with splitRefl off')
    assert.equal(passes.length, 1)
    assert.equal(passes[0].draws.length, SHADE_TILE_BUCKETS, 'march-surface path activates 5-bucket tiled draw')
    assert.equal(m.shadeDrawn.tiled, true)
    m.destroy()
  }

  // 1c. Variant mismatch safety: after loader dismiss (takesUpgrades = false), switching to an un-tiled variant (fog)
  // never draws mismatched day tiled pipelines once fog monolith is ready, and stays tiled only when shade.key itself has 5/5 ready.
  {
    const stub = makeStubDevice({ holdTiled: false })
    initPipelineRegistry(stub.device, { activeTier: 'high', mode: 'play', upgrades: true, maxConcurrentCompiles: 8, maxHeavyCompiles: 8 })
    const m = await marcher(stub.device, 'rg11b10ufloat', makeFakeWorld(stub.device), false, true, [320, 180], {
      deferNonCritical: true, bootMirrors: true, gtao: true, gi: false, sparseVis: true, splitRefl: true, tileLists: true, fastShade: false, phone: false,
    })
    m.warmSecondary()
    await m.whenWarm()
    const target = makeTarget(stub.device, [320, 180])
    m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS | MIRRORS, 1)
    await new Promise((r) => setTimeout(r, 20))
    markLoaderDismissed(stub.device)
    m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS | MIRRORS, 2)
    assert.equal(m.shadeDrawn.tiled, true, 'active day variant stays tiled after loader dismiss')

    // Enable fog after loader dismiss: fog monolith compiles without tiled pipelines -> MUST fall back cleanly to monolith!
    m.fog = 0.5
    m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS | MIRRORS, 3)
    await m.whenWarm()
    const startPass = stub.renderPasses.length
    m.draw(stub.device.createCommandEncoder(), target, sampleView, SHADOWS | MIRRORS, 4)
    const passes = stub.renderPasses.slice(startPass).filter((p) => p.label === 'march-shade')
    assert.equal(m.shadeDrawn.wanted, true)
    assert.equal(m.classPipelinesReady(m.shadeDrawn.key), null)
    assert.equal(passes[0].draws.length, 1)
    assert.equal(passes[0].draws[0].kind, 'draw')
    assert.equal(m.shadeDrawn.tiled, false, 'fog variant without tiled class pipelines falls back cleanly to monolith')
    m.destroy()
  }

  console.log('  ok   draw.ts 5-bucket indirect dispatch, single render pass, 1x bind groups, and all monolith fallbacks')
}

// ── CPU Test 2: Exact vsTile NDC pixel coverage at non-mod-16 resolutions & grow-only dynamic-res shrink ──
function testVsTileCoverageAndDynamicRes() {
  // Exact WebGPU top-left rasterization rule in framebuffer space (pixel centers at (x + 0.5, y + 0.5)).
  const edgeFn = (ax, ay, bx, by, px, py) => (bx - ax) * (py - ay) - (by - ay) * (px - ax)
  const isTopLeft = (ax, ay, bx, by) => (ay === by && bx < ax) || by < ay
  const triCovers = (a, b, c, px, py) => {
    const e0 = edgeFn(a[0], a[1], b[0], b[1], px, py)
    const e1 = edgeFn(b[0], b[1], c[0], c[1], px, py)
    const e2 = edgeFn(c[0], c[1], a[0], a[1], px, py)
    return (e0 > 0 || (e0 === 0 && isTopLeft(a[0], a[1], b[0], b[1])))
      && (e1 > 0 || (e1 === 0 && isTopLeft(b[0], b[1], c[0], c[1])))
      && (e2 > 0 || (e2 === 0 && isTopLeft(c[0], c[1], a[0], a[1])))
  }
  const ndcToFb = ([nx, ny], w, h) => [(nx + 1) * 0.5 * w, (1 - ny) * 0.5 * h]

  // Check full per-pixel coverage across non-mod-16 resolutions (exact 1 hit per pixel, 0 missed, 0 double-drawn).
  const cases = [
    { w: 853, h: 481, allocW: 853, allocH: 481, label: '853x481 (non-mod-16)' },
    { w: 645, h: 363, allocW: 853, allocH: 481, label: '645x363 inside 853x481 grow-only tileListsBuf' },
    { w: 1280, h: 720, allocW: 1280, allocH: 720, label: '1280x720' },
    { w: 1920, h: 1080, allocW: 1920, allocH: 1080, label: '1920x1080 (non-mod-16 height)' },
    { w: 3384, h: 1289, allocW: 3384, allocH: 1289, label: '3384x1289 (Ultra non-mod-16)' },
    { w: 3385, h: 1291, allocW: 3385, allocH: 1291, label: '3385x1291 (1px/11px partial borders)' },
    { w: 1692, h: 645, allocW: 3384, allocH: 1289, label: '1692x645 inside 3384x1289 grow-only tileListsBuf' },
  ]

  for (const { w, h, allocW, allocH, label } of cases) {
    const [tilesX, tilesY] = shadeTileGrid(w, h)
    const [allocTilesX, allocTilesY] = shadeTileGrid(allocW, allocH)
    const maxTiles = allocTilesX * allocTilesY

    // Build real packed vis0.w words spanning all 6 shade tile buckets (sky, ground, wall, soft, surveyed, clear/glass).
    const WORD_SKY = 0
    const WORD_GROUND = ((1 << 23) | (3 << 20) | 6) >>> 0 // hitValid, face +Y, asphalt
    const WORD_WALL = ((1 << 23) | (0 << 20) | 8) >>> 0 // hitValid, face +X, brick
    const WORD_SOFT = ((1 << 23) | (3 << 20) | 13) >>> 0 // hitValid, face +Y, leaves
    const WORD_SURVEYED = ((1 << 29) | (1 << 23) | (0 << 20) | 9) >>> 0 // surveyed wall, hitValid, face +X, plaster
    const WORD_CLEAR = ((1 << 23) | (1 << 24) | (0 << 20) | 11) >>> 0 // hitValid + pane, glass
    const vis0W = new Uint32Array(w * h)
    const classes = new Uint8Array(w * h)
    const band = Math.max(1, Math.floor(w / 6))
    for (let y = 0; y < h; y++) {
      const row = y * w
      for (let x = 0; x < w; x++) {
        if (x < band) { vis0W[row + x] = WORD_SKY; classes[row + x] = CLASS_SKY }
        else if (x < band * 2) { vis0W[row + x] = WORD_GROUND; classes[row + x] = CLASS_GROUND }
        else if (x < band * 3) { vis0W[row + x] = WORD_WALL; classes[row + x] = CLASS_WALL }
        else if (x < band * 4) { vis0W[row + x] = WORD_SOFT; classes[row + x] = CLASS_SOFT }
        else if (x < band * 5) { vis0W[row + x] = WORD_SURVEYED; classes[row + x] = 5 }
        else { vis0W[row + x] = WORD_CLEAR; classes[row + x] = CLASS_CLEAR }
      }
    }
    const { counts, tileCounts, totalSpans, lists: tightLists, maxTiles: tightStride } = classifyShadeTiles16(vis0W, null, w, h, true)
    // Simulate GPU grow-only tileListsBuf (`5 * allocMaxTiles` u32s) when viewport shrinks inside larger allocation.
    const lists = new Uint32Array(maxTiles * SHADE_TILE_BUCKETS)
    for (let b = 0; b < SHADE_TILE_BUCKETS; b++) {
      lists.set(tightLists.subarray(b * tightStride, b * tightStride + counts[b]), b * maxTiles)
    }
    const bucketStride = Math.floor(lists.length / SHADE_TILE_BUCKETS)
    assert.equal(bucketStride, maxTiles, `${label}: vsTile arrayLength(&shadeTileLists) / 5u === maxTiles`)
    assert.equal(tileCounts.reduce((a, b) => a + b, 0), tilesX * tilesY, `${label}: disjoint tile sum === tilesX * tilesY`)
    assert.ok(totalSpans < (tilesX * tilesY) / 4, `${label}: horizontal coalescing shrinks quads dramatically (${totalSpans} spans vs ${tilesX * tilesY} tiles)`)
    for (let b = 0; b < SHADE_TILE_BUCKETS; b++) {
      assert.ok(counts[b] > 0 && counts[b] <= tileCounts[b], `${label}: bucket ${b} (${SHADE_TILE_BUCKET_NAMES[b]}) has ${counts[b]} spans for ${tileCounts[b]} tiles`)
    }

    // Rasterize every emitted horizontal span across all 5 buckets using exact vsTile span math + verify strict scanline order!
    const hits = new Uint8Array(w * h)
    const rowSpans = Array.from({ length: tilesY }, () => [])
    for (let b = 0; b < SHADE_TILE_BUCKETS; b++) {
      let prevTy = -1, prevTxEnd = -1
      for (let iid = 0; iid < counts[b]; iid++) {
        const packed = lists[b * bucketStride + iid]
        const [tx0, spanLen, ty] = unpackShadeTileSpan(packed)
        assert.ok(tx0 >= 0 && spanLen >= 1 && tx0 + spanLen <= tilesX && ty >= 0 && ty < tilesY, `${label}: unpacked span (${tx0}+${spanLen},${ty}) in bounds`)
        if (ty === prevTy) assert.ok(tx0 > prevTxEnd, `${label}: bucket ${b} row ${ty} spans strictly left-to-right and maximally coalesced`)
        else assert.ok(ty > prevTy, `${label}: bucket ${b} rows strictly top-to-bottom`)
        prevTy = ty; prevTxEnd = tx0 + spanLen

        const quad = shadeTileSpanNdcQuad(tx0, spanLen, ty, w, h)
        assert.ok(quad, `${label}: non-degenerate quad for span (${tx0}+${spanLen},${ty})`)
        rowSpans[ty].push({ tx0, tx1: tx0 + spanLen, quad })

        // Check outer viewport edge clamping to exact -1 / +1 NDC.
        if (tx0 === 0) assert.equal(quad.ndc[0], -1)
        if (tx0 + spanLen === tilesX) assert.equal(quad.ndc[2], 1)
        if (ty === 0) assert.equal(quad.ndc[1], 1)
        if (ty === tilesY - 1) assert.equal(quad.ndc[3], -1)

        // Check every pixel in a 1-px halo around the span's expected box against WebGPU triangle rasterization.
        const fb = quad.vertices.map((v) => ndcToFb(v, w, h))
        const px0 = tx0 * SHADE_TILE_SIZE
        const px1 = Math.min((tx0 + spanLen) * SHADE_TILE_SIZE, w)
        const py0 = ty * SHADE_TILE_SIZE
        const py1 = Math.min((ty + 1) * SHADE_TILE_SIZE, h)
        const xStart = Math.max(0, px0 - 1), xEnd = Math.min(w, px1 + 1)
        const yStart = Math.max(0, py0 - 1), yEnd = Math.min(h, py1 + 1)
        for (let py = yStart; py < yEnd; py++) {
          for (let px = xStart; px < xEnd; px++) {
            const cx = px + 0.5, cy = py + 0.5
            const t0 = triCovers(fb[0], fb[1], fb[2], cx, cy)
            const t1 = triCovers(fb[3], fb[4], fb[5], cx, cy)
            assert.ok(!(t0 && t1), `${label}: internal span diagonal never double-draws (${px},${py})`)
            const inside = t0 || t1
            const expected = px >= px0 && px < px1 && py >= py0 && py < py1
            assert.equal(inside, expected, `${label}: pixel (${px},${py}) rasterization matches span (${tx0}+${spanLen},${ty})`)
            if (inside) {
              hits[py * w + px]++
              if (b !== CLASS_ALL) {
                const c = classes[py * w + px]
                const ok = c === b || (b > CLASS_SKY && c === CLASS_SKY) || (b === CLASS_WALL && c === 5)
                assert.ok(ok, `${label}: bucket ${b} covers valid pixel class ${c}`)
              }
            }
          }
        }
      }
    }

    // Confirm bit-identical shared horizontal & vertical span edges across adjacent spans on every row.
    for (let ty = 0; ty < tilesY; ty++) {
      const spans = rowSpans[ty].sort((a, b) => a.tx0 - b.tx0)
      assert.equal(spans[0].tx0, 0)
      assert.equal(spans.at(-1).tx1, tilesX)
      for (let i = 0; i + 1 < spans.length; i++) {
        assert.equal(spans[i].tx1, spans[i + 1].tx0, `${label}: contiguous row ${ty} tiling`)
        assert.equal(spans[i].quad.ndc[2], spans[i + 1].quad.ndc[0], `${label}: bit-identical shared X edge on row ${ty}`)
      }
      if (ty + 1 < tilesY) {
        const nextRow = rowSpans[ty + 1]
        assert.equal(spans[0].quad.ndc[3], nextRow[0].quad.ndc[1], `${label}: bit-identical shared Y edge row ${ty}->${ty + 1}`)
      }
    }

    // Confirm EVERY pixel in [0, W) x [0, H) (including right/bottom partial borders!) was hit EXACTLY ONCE.
    let missed = 0, duped = 0
    for (let i = 0; i < hits.length; i++) {
      if (hits[i] === 0) missed++
      else if (hits[i] > 1) duped++
    }
    assert.equal(missed, 0, `${label}: 0 uncovered pixels`)
    assert.equal(duped, 0, `${label}: 0 double-drawn pixels`)
  }

  // Also test full-width single-class coalescing at 3384x1289 (423x162 = 68,526 tiles -> 162 spans, 423x reduction!).
  const [uTx, uTy] = shadeTileGrid(3384, 1289)
  const fullSkyGrid = new Uint32Array(uTx * uTy).fill(CLASS_SKY)
  const fullSky = coalesceShadeTileSpans(fullSkyGrid, uTx, uTy)
  assert.equal(fullSky.totalSpans, uTy, `full-width 3384x1289 sky collapses ${uTx * uTy} tiles into ${uTy} horizontal spans`)
  assert.deepEqual(unpackShadeTileSpan(fullSky.lists[CLASS_SKY * fullSky.maxTiles + (uTy - 1)]), [0, uTx, uTy - 1])

  console.log(`  ok   vsTile span NDC coverage & strict scanline order exact (1 hit/px, 0 missed, 0 double-drawn) across ${cases.length} resolutions & dynamic-res shrinks`)
}

// ── CPU Test 3: scripts/frame-ledger.ts --paired classShade readiness & tiled confirmation ──
function testFrameLedgerPairingContract() {
  const hereDir = fileURLToPath(new URL('.', import.meta.url))
  const ledgerSrc = readFileSync(resolve(hereDir, '../../scripts/frame-ledger.ts'), 'utf8')
  assert.match(ledgerSrc, /classShade/, 'frame-ledger.mjs handles --paired classShade')
  assert.match(ledgerSrc, /shadeDrawn\?\.tiled/, 'frame-ledger.mjs records shadeDrawn.tiled per arm')
  assert.match(ledgerSrc, /classPipelinesReady/, 'frame-ledger.mjs waits for classPipelinesReady before timing classShade')
  console.log('  ok   scripts/frame-ledger.ts --paired classShade waits for 5/5 class pipelines and checks shadeDrawn.tiled')
}

// ── GPU Test (--gpu): Live WebGPU pixel parity (5-bucket tiled vs monolith) across day, night, rain, non-mod-16 & dynamic-res ──
async function runGpuSyntheticParity() {
  const { start } = await import('./kit.mjs')
  const { servePagedSectors } = await import('./lib/paged-sectors.ts')
  const { url, page: open, check, finish } = await start()

  try {
    const page = await open({ size: [900, 520], dpr: 1 })
    await servePagedSectors(page)
    await page.route('**/probe-shade-class-parity', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        headers: {
          'Cross-Origin-Opener-Policy': 'same-origin',
          'Cross-Origin-Embedder-Policy': 'require-corp',
        },
        body: '<!doctype html><meta charset="utf-8"><title>Shade Class Parity Probe</title>',
      }),
    )
    await page.goto(`${url}/probe-shade-class-parity`)

    const results = await page.evaluate(async () => {
      /** @type {any} */
      const gpuMod = await import('/probe/gpu.ts')
      /** @type {any} */
      const marchMod = await import('/page/march.ts')
      /** @type {any} */
      const regMod = await import('/page/pipeline-registry.ts')
      const { pagedSectors } = await import('/paged-sectors.js')
      const coreModule = await WebAssembly.compileStreaming(fetch('/page/core.wasm'))

      const gpu = await gpuMod.openGpu()
      const { device } = gpu
      regMod.initPipelineRegistry(device, {
        activeTier: 'high',
        mode: 'play',
        upgrades: true,
        maxConcurrentCompiles: 4,
        maxHeavyCompiles: 4,
      })

      const fmt = 'rgba16float'
      const { SHADOWS, MIRRORS, SHADE_CLASS_OFF: CLASS_OFF, marcher: createMarcher } = marchMod

      const GRID = [4, 4, 4]
      const SLOTS = GRID[0] * GRID[1] * GRID[2]
      const SUPER = (SLOTS / 64) * 2
      const ROOFS_OFF = SLOTS + SUPER
      const BLOCK_ROOFS_OFF = ROOFS_OFF + GRID[0] * GRID[2]
      const STRIDE = BLOCK_ROOFS_OFF + (GRID[0] * GRID[2]) / 16
      const POOL_WORDS = 1 << 19
      const poolBuffer = device.createBuffer({ size: POOL_WORDS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      const topBuffer = device.createBuffer({ size: STRIDE * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      const levelState = {
        index: 0, grid: GRID, origin: [0, 0, 0], whole: { low: [0, 0, 0], high: [...GRID] }, roof: 0, roofs: [0, 0, 0, 0],
      }
      const world = {
        options: { grid: GRID, levels: 1, poolWords: POOL_WORDS, surveyedWalls: false, bricks: false, fineSun: false, fine: 0, workers: 0 },
        levels: [levelState], stride: STRIDE, poolBuffer, topBuffer, flush() {},
      }

      // Build one rich multi-class scene hitting all 5 buckets: sky, ground (asphalt+concrete+wet overhang),
      // wall (brick+plaster+lamp), soft (foliage canopy+grass), and fallback/clear (glass pane + bay water + edges).
      const ASPHALT = 6, CONCRETE = 7, BRICK = 8, PLASTER = 9, GLASS = 11, LEAVES = 13, WATER = 5, GRASS = 4
      const LAMP_WARM = 15 | (46 << 8)
      const WHITE_PLASTER = PLASTER | (1 << 8)
      const RED_PLASTER = PLASTER | (16 << 8)

      const sectors = new Map()
      const keyOf = (sx, sy, sz) => sx + 4 * (sz + 4 * sy)
      const ensure = (sx, sy, sz) => {
        const k = keyOf(sx, sy, sz)
        let arr = sectors.get(k)
        if (!arr) { arr = new Uint16Array(64 * 64 * 64); sectors.set(k, arr) }
        return arr
      }
      const setCell = (x, y, z, kind) => {
        if (x < 0 || x >= 256 || y < 0 || y >= 256 || z < 0 || z >= 256) return
        const arr = ensure(x >> 6, y >> 6, z >> 6)
        arr[((y & 63) * 64 + (z & 63)) * 64 + (x & 63)] = kind & 0xffff
      }
      const fillBox = (x0, y0, z0, x1, y1, z1, kind) => {
        for (let y = Math.max(0, y0); y < Math.min(256, y1); y++) {
          for (let z = Math.max(0, z0); z < Math.min(256, z1); z++) {
            for (let x = Math.max(0, x0); x < Math.min(256, x1); x++) setCell(x, y, z, kind)
          }
        }
      }

      // Ground: asphalt roadway + concrete sidewalk + dry rain-shadow overhang.
      fillBox(0, 0, 0, 128, 12, 128, ASPHALT)
      fillBox(0, 12, 0, 28, 13, 128, CONCRETE)
      fillBox(6, 23, 34, 28, 25, 52, CONCRETE)
      // Water basin in midground (clear class).
      fillBox(44, 11, 36, 78, 12, 46, WATER)
      // Left wall mass: brick + white plaster + warm wall lamps (pure wall tiles).
      fillBox(6, 12, 66, 52, 42, 70, BRICK)
      fillBox(6, 12, 62, 30, 32, 66, WHITE_PLASTER)
      fillBox(16, 26, 61, 20, 30, 62, LAMP_WARM)
      fillBox(38, 26, 65, 42, 30, 66, LAMP_WARM)
      // Center glass facade with red interior wall behind it + red sunlit wall behind camera (clear + mirror reflections).
      fillBox(52, 12, 64, 76, 38, 66, GLASS | 128)
      fillBox(52, 12, 72, 76, 38, 74, RED_PLASTER)
      fillBox(20, 12, 4, 108, 54, 6, RED_PLASTER)
      // Right soft mass: grass strip + tall leaf canopy (pure soft tiles).
      fillBox(78, 12, 46, 122, 14, 64, GRASS)
      fillBox(78, 16, 54, 122, 42, 72, LEAVES)

      const top = new Uint32Array(STRIDE)
      const topI32 = new Int32Array(top.buffer)
      for (let i = 0; i < GRID[0] * GRID[2]; i++) topI32[ROOFS_OFF + i] = -1000000
      topI32[BLOCK_ROOFS_OFF] = -1000000
      const pages = pagedSectors(coreModule, POOL_WORDS)
      let maxRoof = -1000000
      for (let sy = 0; sy < 4; sy++) for (let sz = 0; sz < 4; sz++) for (let sx = 0; sx < 4; sx++) {
        const arr = sectors.get(keyOf(sx, sy, sz))
        if (!arr) continue
        const enc = pages.put(arr, [sx, sy, sz])
        if (!enc) continue
        const slot = sx + 4 * (sz + 4 * sy)
        top[slot] = enc.root
        if (slot < 32) top[SLOTS] |= (1 << slot) >>> 0
        else top[SLOTS + 1] |= (1 << (slot - 32)) >>> 0
        const topY = sy * 64 + enc.high
        const colIdx = ROOFS_OFF + sx + 4 * sz
        if (topY > topI32[colIdx]) topI32[colIdx] = topY
        if (topY > maxRoof) maxRoof = topY
      }
      topI32[BLOCK_ROOFS_OFF] = maxRoof
      levelState.roof = maxRoof
      levelState.roofs = [maxRoof, maxRoof, maxRoof, maxRoof]
      pages.flush((at, words) => device.queue.writeBuffer(poolBuffer, at * 4, words))
      device.queue.writeBuffer(topBuffer, 0, top)

      function lookAt(eye, target, tanHalf = 0.56) {
        let fx = target[0] - eye[0], fy = target[1] - eye[1], fz = target[2] - eye[2]
        const fl = Math.hypot(fx, fy, fz) || 1
        fx /= fl; fy /= fl; fz /= fl
        let rx = -fz, ry = 0, rz = fx
        const rl = Math.hypot(rx, ry, rz) || 1
        rx /= rl; ry /= rl; rz /= rl
        return { eye, forward: [fx, fy, fz], right: [rx, ry, rz], up: [ry * fz - rz * fy, rz * fx - rx * fz, rx * fy - ry * fx], tanHalf }
      }

      const MAX_W = 853, MAX_H = 481
      const m = await createMarcher(device, fmt, world, false, false, [MAX_W, MAX_H], {
        deferNonCritical: false, bootMirrors: true, clusterExpected: true, restirExpected: false,
        gtao: true, gi: false, sparseVis: true, splitRefl: true, tileLists: true, fastShade: false, phone: false,
      })
      await m.localLights.initClustered()
      m.warmSecondary()
      await m.whenWarm()
      m.maps = false

      const maxTarget = gpuMod.offscreen(gpu, [MAX_W, MAX_H], fmt)
      const f16ToF32 = (h) => {
        const s = (h >> 15) ? -1 : 1
        const e = (h >> 10) & 31
        const mant = h & 1023
        if (e === 0) return s * (mant / 1024) * (2 ** -14)
        if (e === 31) return mant === 0 ? s * Infinity : NaN
        return s * (1 + mant / 1024) * (2 ** (e - 15))
      }
      const maxRowBytes = Math.ceil((MAX_W * 8) / 256) * 256
      const rbBuf = device.createBuffer({ size: maxRowBytes * MAX_H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const view = lookAt([64, 24, 18], [64, 24, 66])

      const drawAndRead = async (size, flags, time, nightCluster) => {
        const [w, h] = size
        const to = { ...maxTarget, size, allocSize: [MAX_W, MAX_H] }
        const enc = device.createCommandEncoder()
        if (nightCluster) {
          m.localLights.clear()
          m.localLights.beginFrame(view, 0, 0, 0, 'high', 1.0, 0.0)
          m.localLights.addStreetLamps(new Float32Array([42, 32, 48, 86, 32, 48]), undefined, 2, false)
          m.localLights.finishFrame()
          m.localLights.dispatchCluster(enc, view, w / h)
        } else {
          m.localLights.clear()
        }
        m.draw(enc, to, view, flags, time, undefined, undefined, undefined, {
          resetHistory: true, reflFrame: 0, gtaoFrame: 0, jitter: [0, 0], clusterActive: nightCluster,
        })
        const rowBytes = Math.ceil((w * 8) / 256) * 256
        enc.copyTextureToBuffer({ texture: maxTarget.texture }, { buffer: rbBuf, bytesPerRow: rowBytes }, [w, h])
        device.queue.submit([enc.finish()])
        await rbBuf.mapAsync(GPUMapMode.READ, 0, rowBytes * h)
        const u16 = new Uint16Array(rbBuf.getMappedRange(0, rowBytes * h).slice(0))
        rbBuf.unmap()
        const stride = rowBytes / 2
        const rgb = new Float32Array(w * h * 3)
        let nonFinite = 0, neg = 0
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const si = y * stride + x * 4, di = (y * w + x) * 3
            const r = f16ToF32(u16[si]), g = f16ToF32(u16[si + 1]), b = f16ToF32(u16[si + 2])
            if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) nonFinite++
            else if (r < -1e-4 || g < -1e-4 || b < -1e-4) neg++
            rgb[di] = r; rgb[di + 1] = g; rgb[di + 2] = b
          }
        }
        return { rgb, w, h, nonFinite, neg, shadeDrawn: { ...m.shadeDrawn } }
      }

      const waitTiledReady = async (size, flags, time, nightCluster) => {
        m.ablate = null
        const deadline = performance.now() + 90_000
        while (performance.now() < deadline) {
          await drawAndRead(size, flags, time, nightCluster)
          if (m.shadeDrawn.wanted && m.glassReady && m.reflRan && m.tileListsRan && m.shadeDrawn.tiled && m.classPipelinesReady(m.shadeDrawn.key)) {
            return true
          }
          await new Promise((r) => setTimeout(r, 80))
        }
        return false
      }

      const compareFrames = (a, b) => {
        let maxAbs = 0, maxDisplay = 0, maxRel = 0, maxBorderAbs = 0, diffOverTol = 0
        const w = a.w, h = a.h
        const toDisp = (v) => Math.max(0, Math.min(1, v / (1 + Math.max(0, v))))
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const i = (y * w + x) * 3
            const isBorder = x === w - 1 || y === h - 1 || x === 0 || y === 0
            let pxDiff = false
            for (let c = 0; c < 3; c++) {
              const va = a.rgb[i + c], vb = b.rgb[i + c]
              const absD = Math.abs(va - vb)
              const dispD = Math.abs(toDisp(va) - toDisp(vb))
              const relD = absD / Math.max(1, Math.abs(vb))
              if (absD > maxAbs) maxAbs = absD
              if (dispD > maxDisplay) maxDisplay = dispD
              if (relD > maxRel) maxRel = relD
              if (isBorder && absD > maxBorderAbs) maxBorderAbs = absD
              if (dispD > 1 / 255 || relD > 1 / 255) pxDiff = true
            }
            if (pxDiff) diffOverTol++
          }
        }
        return { maxAbs, maxDisplay, maxRel, maxBorderAbs, diffOverTol }
      }

      const scenarios = [
        { name: 'day-853x481', size: [853, 481], sun: [0.35, 0.80, 0.48], day: 1, low: 0, direct: 1, rain: 0, cloud: 0, fog: 0, nightCluster: false },
        { name: 'rain-853x481', size: [853, 481], sun: [0.35, 0.80, 0.48], day: 0.7, low: 0.2, direct: 0.6, rain: 0.85, cloud: 0.55, fog: 0, nightCluster: true },
        { name: 'night-853x481', size: [853, 481], sun: [0.2, -0.3, 0.9], day: 0, low: 1, direct: 0, rain: 0, cloud: 0, fog: 0, nightCluster: true },
        { name: 'day-dynres-645x363', size: [645, 363], sun: [0.35, 0.80, 0.48], day: 1, low: 0, direct: 1, rain: 0, cloud: 0, fog: 0, nightCluster: false },
      ]

      const reports = []
      for (const s of scenarios) {
        m.rain = s.rain; m.cloud = s.cloud; m.fog = s.fog
        m.light(s.sun, s.day, s.low, s.direct)
        const ready = await waitTiledReady(s.size, SHADOWS | MIRRORS, 1.0, s.nightCluster)
        // Settle one steady frame at t=1.0 so road runoff dt=0 for both captures.
        m.ablate = null
        const frameTiled = await drawAndRead(s.size, SHADOWS | MIRRORS, 1.0, s.nightCluster)
        const tileStats = await m.readShadeTileStats()

        m.ablate = new Set([CLASS_OFF])
        const frameMono = await drawAndRead(s.size, SHADOWS | MIRRORS, 1.0, s.nightCluster)
        m.ablate = null

        reports.push({
          name: s.name,
          size: s.size,
          ready,
          tiledState: frameTiled.shadeDrawn,
          monoState: frameMono.shadeDrawn,
          tileStats,
          tiledNonFinite: frameTiled.nonFinite,
          tiledNeg: frameTiled.neg,
          monoNonFinite: frameMono.nonFinite,
          monoNeg: frameMono.neg,
          diff: compareFrames(frameTiled, frameMono),
        })
      }

      const faults = [...(gpu.faults ?? [])]
      rbBuf.destroy()
      m.destroy()
      return { reports, faults }
    })

    check(results.faults.length === 0, `0 WebGPU validation faults (got ${results.faults.length}${results.faults.length ? `: ${results.faults.slice(0, 3).join('; ')}` : ''})`)
    for (const r of results.reports) {
      check(r.ready, `${r.name}: 5/5 class pipelines became ready`)
      check(r.tiledState.wanted && r.tiledState.tiled === true, `${r.name}: classShade ON drew tiled (tiled=${r.tiledState.tiled}, key=${r.tiledState.key})`)
      check(r.monoState.wanted && r.monoState.tiled === false && r.monoState.key === r.tiledState.key, `${r.name}: classShade OFF fell back to same-key monolith (tiled=${r.monoState.tiled})`)
      check(r.tileStats && r.tileStats.tileCounts.reduce((a, b) => a + b, 0) === r.tileStats.totalTiles, `${r.name}: tile bucket sum === totalTiles (${r.tileStats?.tileCounts.join('+')} vs ${r.tileStats?.totalTiles})`)
      check(r.tileStats && r.tileStats.totalSpans > 0 && r.tileStats.totalSpans < r.tileStats.totalTiles, `${r.name}: horizontal row-span coalescing reduced quads (${r.tileStats?.totalSpans} spans vs ${r.tileStats?.totalTiles} tiles)`)
      check(r.tileStats && r.tileStats.counts.every((n, b) => (b < 5 ? n > 0 : n >= 0) && n <= r.tileStats.tileCounts[b]), `${r.name}: buckets exercised with coalesced spans (${r.tileStats?.counts.join(', ')} spans / ${r.tileStats?.tileCounts.join(', ')} tiles)`)
      check(r.tiledNonFinite === 0 && r.tiledNeg === 0 && r.monoNonFinite === 0 && r.monoNeg === 0, `${r.name}: 0 NaN/Inf/negative pixels`)
      check(r.diff.maxDisplay <= 1 / 255 && r.diff.maxRel <= 1 / 255 && r.diff.diffOverTol === 0, `${r.name}: pixel parity <= 1/255 (maxAbs=${r.diff.maxAbs.toExponential(2)}, maxDisp=${r.diff.maxDisplay.toExponential(2)}, maxRel=${r.diff.maxRel.toExponential(2)}, borderAbs=${r.diff.maxBorderAbs.toExponential(2)}, over=${r.diff.diffOverTol})`)
    }
  } finally {
    await finish('shade-class-parity')
  }
}

// ── Live SF Parity Mode (--sf [--dist <dir>]): Clay St day / night / rain on a built SF release ──
async function runLiveSfParity() {
  const { arg, CHROME, has, here, launchChrome, turn } = await import('./kit.mjs')
  const { ROUTES, ROUTE_START_M, routeMath, routeQuery } = await import('./play-route.mjs')
  const dist = resolve(here, arg('dist', process.env.ENGINE_SF_DIST ?? 'dist-sf'))
  const size = arg('size', '1280x720').split('x').map(Number)
  if (!existsSync(join(dist, 'sf', 'index.html'))) {
    throw new Error(`${join(dist, 'sf', 'index.html')} is missing (build SF first or pass --dist <dir>)`)
  }
  const route = ROUTES.clay, math = routeMath()
  const [x, z] = math.pointAt(route.line, ROUTE_START_M)
  const yaw = math.along(route.line, x, z).heading + Math.PI / 2
  const STATIONS = [
    { name: 'clay-day', hour: 13, rain: 0 },
    { name: 'clay-night', hour: 22, rain: 0 },
    { name: 'clay-rain', hour: 15, rain: 0.8 },
  ]
  const back = await turn()
  let site = null, browser = null
  const failures = []
  const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
  try {
    site = has('built') ? await (await import('../player/serve.ts')).plain(dist, '127.0.0.1') : await (await import('./sf-overlay.mjs')).overlay(dist, resolve(arg('code', here)))
    browser = await launchChrome({ ...CHROME })
    const context = await browser.newContext({ viewport: { width: size[0], height: size[1] }, deviceScaleFactor: 1, bypassCSP: true })
    await context.addInitScript(() => localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup: 'ultra', autoDetect: false })))
    const page = await context.newPage()
    page.on('pageerror', (e) => failures.push(`page error: ${e.message}`))
    await page.goto(`${site.url}/sf/index.html?${routeQuery(route, { ...STATIONS[0], query: 'intro=0&cars=0&people=0&scale=1' })}`, { waitUntil: 'domcontentloaded', timeout: 120_000 })
    await page.waitForFunction(() => document.documentElement?.dataset?.failed === '1' || globalThis.engine?.seen?.whole > 0, null, { timeout: 300_000 })
    if (await page.evaluate(() => document.documentElement.dataset.failed === '1')) throw new Error('SF page failed to open')

    for (const station of STATIONS) {
      await page.evaluate(({ x, z, yaw, hour, rain }) => {
        const e = globalThis.engine
        e.realmControls?.fold?.(true)
        e.me.walk(false)
        Object.assign(e.pose, { x, z, y: e.ground(x, z) + 3, yaw, pitch: -0.05 })
        e.scale = 1; e.hour = hour; e.rain = rain
      }, { x, z, yaw, ...station })
      await page.waitForFunction(() => {
        const e = globalThis.engine, s = e.world.stats, m = e.march, d = m.shadeDrawn
        return s.ready > 0 && s.wanted === 0 && s.stale === 0 && e.far?.whole && m.glassReady && d.wanted && d.tiled && m.classPipelinesReady(d.key) !== null
      }, null, { timeout: 120_000 })

      const res = await page.evaluate(async () => {
        const e = globalThis.engine, m = e.march, device = e.gpu.device
        const origDraw = m.draw
        let captured = null
        try {
          await new Promise((done, fail) => {
            const limit = setTimeout(() => fail(new Error('timed out waiting for next SF march draw')), 15_000)
            m.draw = function (encoder, to, view, flags, time, timing, only, starts, extra) {
              origDraw.call(this, encoder, to, view, flags, time, timing, only, starts, extra)
              if (captured || only || (flags & (8 | 16)) !== 0) return
              captured = { size: [to.size[0], to.size[1]], view, flags, time, starts, extra }
              queueMicrotask(() => { e.resting = true; clearTimeout(limit); done() })
            }
          })
          await device.queue.onSubmittedWorkDone()
          const [w, h] = captured.size
          const makeTex = (label) => device.createTexture({ label, size: [w, h], format: e.gpu.sceneFormat, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC })
          const depth = device.createTexture({ label: 'parity-depth', size: [w, h], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT })
          const texA = makeTex('parity-tiled'), texB = makeTex('parity-mono')
          const detExtra = { ...(captured.extra ?? {}), jitter: [0, 0], resetHistory: true, preserveHistory: true, reflFrame: 0, gtaoFrame: 0, skipGi: true, skipRestir: true }
          const prevOff = m.ablate
          try {
            // Settle one steady draw at captured.time so volumetric clouds, runoff, and temporal state see dt=0 on both arms.
            m.ablate = null
            let enc = device.createCommandEncoder()
            origDraw.call(m, enc, { color: texA.createView(), depth: depth.createView(), size: [w, h], allocSize: [w, h], format: e.gpu.sceneFormat }, captured.view, captured.flags, captured.time, undefined, undefined, captured.starts, detExtra)
            device.queue.submit([enc.finish()])
            await device.queue.onSubmittedWorkDone()

            // Capture A (tiled ON) and Capture B (monolith) back-to-back with zero JS event-loop yield between them
            // so async worker/streaming uploads cannot mutate GPU buffers between the two arms.
            m.ablate = null
            enc = device.createCommandEncoder()
            origDraw.call(m, enc, { color: texA.createView(), depth: depth.createView(), size: [w, h], allocSize: [w, h], format: e.gpu.sceneFormat }, captured.view, captured.flags, captured.time, undefined, undefined, captured.starts, detExtra)
            device.queue.submit([enc.finish()])
            const stateA = { ...m.shadeDrawn }

            // Capture B (monolith via classShade ablation)
            m.ablate = new Set(['classShade'])
            enc = device.createCommandEncoder()
            origDraw.call(m, enc, { color: texB.createView(), depth: depth.createView(), size: [w, h], allocSize: [w, h], format: e.gpu.sceneFormat }, captured.view, captured.flags, captured.time, undefined, undefined, captured.starts, detExtra)
            device.queue.submit([enc.finish()])
            await device.queue.onSubmittedWorkDone()
            const stateB = { ...m.shadeDrawn }

            const a = await m.captureBuffers({ color: texA.createView(), width: w, height: h, includeVis0: false })
            const b = await m.captureBuffers({ color: texB.createView(), width: w, height: h, includeVis0: false })
            const toDisp = (v) => Math.max(0, Math.min(1, v / (1 + Math.max(0, v))))
            let maxDisp = 0, maxRel = 0, nonFinite = 0, neg = 0, overTol = 0
            for (let i = 0; i < w * h; i++) {
              let pxOver = false
              for (let c = 0; c < 3; c++) {
                const va = a.samples[i * 9 + c], vb = b.samples[i * 9 + c]
                if (!Number.isFinite(va) || !Number.isFinite(vb)) { nonFinite++; continue }
                if (va < -1e-4 || vb < -1e-4) neg++
                const d = Math.abs(toDisp(va) - toDisp(vb))
                const r = Math.abs(va - vb) / Math.max(1, Math.abs(vb))
                if (d > maxDisp) maxDisp = d
                if (r > maxRel) maxRel = r
                if (d > 1 / 255 || r > 1 / 255) pxOver = true
              }
              if (pxOver) overTol++
            }
            return { w, h, stateA, stateB, maxDisp, maxRel, nonFinite, neg, overTol, faults: (e.gpu.faults ?? []).slice(0, 5) }
          } finally {
            m.ablate = prevOff
            texA.destroy(); texB.destroy(); depth.destroy()
          }
        } finally {
          m.draw = origDraw
          e.resting = false
        }
      })

      check(res.stateA.tiled === true && res.stateB.tiled === false, `${station.name}: Arm A tiled=${res.stateA.tiled}, Arm B tiled=${res.stateB.tiled} (${res.w}x${res.h})`)
      check(res.nonFinite === 0 && res.neg === 0, `${station.name}: 0 NaN/negative pixels`)
      check(res.maxDisp <= 1 / 255 && res.maxRel <= 1 / 255 && res.overTol === 0, `${station.name}: maxDisp=${res.maxDisp.toExponential(2)}, maxRel=${res.maxRel.toExponential(2)}, overTol=${res.overTol}`)
      check(res.faults.length === 0, `${station.name}: 0 WebGPU faults${res.faults.length ? ` (${res.faults.join('; ')})` : ''}`)
    }
  } finally {
    await browser?.close().catch(() => {})
    site?.stop?.()
    back()
  }
  if (failures.length) throw new Error(`live SF parity failed:\n  ${failures.join('\n  ')}`)
}

async function main() {
  const args = new Set(process.argv.slice(2))
  const noDraw = args.has('--no-draw')
  console.log('shade-class-parity: running CPU contract & vsTile coverage tests')
  await testDrawDispatchAndFallbacks()
  testVsTileCoverageAndDynamicRes()
  testFrameLedgerPairingContract()
  if (args.has('--sf') && !noDraw) {
    console.log('shade-class-parity: running live SF pixel parity (--sf)')
    await runLiveSfParity()
  } else if (args.has('--gpu') && !noDraw) {
    console.log('shade-class-parity: running live WebGPU pixel parity (--gpu)')
    await runGpuSyntheticParity()
  }
  console.log('shade-class-parity: ALL OK')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
