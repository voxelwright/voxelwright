// #2646. Record the real injection commands and uniforms without running WebGPU.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createVoxelGI } from '../page/gi.ts'
import { FULL_LIGHT_BUDGET, lightBudgetFor, setLightBudget } from '../page/light-budget.ts'

Object.assign(globalThis, {
  GPUShaderStage: { COMPUTE: 1 },
  GPUBufferUsage: { STORAGE: 1, UNIFORM: 2, COPY_SRC: 4, COPY_DST: 8 },
  GPUTextureUsage: { TEXTURE_BINDING: 1, STORAGE_BINDING: 2, COPY_SRC: 4, COPY_DST: 8 },
  engine: { off: new Set() },
})

async function recorder() {
  const uniforms = new Map()
  const floatUniforms = new Map()
  let temporalUniforms = null
  const device = {
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createComputePipelineAsync: async d => d,
    createBindGroupLayout: d => d, createPipelineLayout: d => d, createBindGroup: d => d,
    createSampler: d => d, createBuffer: d => d, createTexture: d => ({ ...d, createView: () => ({}) }),
    queue: {
      writeTexture() {},
      writeBuffer(buffer, offset, data) {
        if (buffer.label.startsWith('gi-inject-ubo-')) {
          const copy = data.slice(0)
          uniforms.set(Number(buffer.label.at(-1)), new Uint32Array(copy))
          floatUniforms.set(Number(buffer.label.at(-1)), new Float32Array(copy))
        } else if (buffer.label === 'gi-temporal-ubo') {
          temporalUniforms = new Float32Array(data.slice(0))
        }
      },
    },
  }
  const gi = await createVoxelGI(device)
  const source = { originCells: [0, 0, 0], voxelCells: 8, size: [64, 32, 64], albedoOpacity: {}, emissiveSun: {} }
  const input = {
    cameraPosCells: [0, 0, 0], source, sunDir: [0, 1, 0], sunIrradiance: [1, 1, 1],
    sky: { zenith: [1, 1, 1], horizon: [1, 1, 1] }, amortizeStride: 8,
  }
  const cam = { eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 1, aspect: 1 }
  const dummyView = {}
  const draw = (extra = {}) => {
    const passes = [], mips = [], faces = []
    uniforms.clear()
    floatUniforms.clear()
    const encoder = {
      beginComputePass(desc) {
        return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() { passes.push(desc) }, end() {} }
      },
      copyTextureToTexture(src, dst, size) { mips.push([src.texture.label, dst.texture.label, src.mipLevel, dst.mipLevel, size]) },
      copyBufferToBuffer(src, from, dst, to, size) {
        assert.ok(src.usage & GPUBufferUsage.COPY_SRC)
        faces.push([src.label, dst.label, from, to, size])
      },
    }
    const querySet = {}
    gi.inject(encoder, { ...input, ...extra }, {
      inject: { querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
      mip: { querySet, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 },
    })
    // Demand adds mark, compact and worklist passes between the grid and its mips.
    const grid = passes.filter(p => p.label.startsWith('gi-inject-c') || p.label.startsWith('gi-mip-c'))
    const active = grid.filter(p => p.label.startsWith('gi-inject-c')).map(p => Number(p.label.at(-1)))
    assert.deepEqual(grid.map(p => p.label), [
      ...active.map(c => 'gi-inject-c' + c), ...active.flatMap(c => [`gi-mip-c${c}-m1`, `gi-mip-c${c}-m2`]),
    ])
    assert.equal(passes[0].timestampWrites.beginningOfPassWriteIndex, 0)
    assert.equal(grid[active.length - 1].timestampWrites?.endOfPassWriteIndex, extra.demand ? undefined : 1)
    assert.equal(grid[active.length].timestampWrites.beginningOfPassWriteIndex, 2)
    assert.equal(passes.at(-1).timestampWrites.endOfPassWriteIndex, 3)
    return { active, mips, faces, uniforms, floatUniforms }
  }
  draw.trace = (extra = {}) => {
    temporalUniforms = null
    const encoder = {
      beginComputePass() { return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} } },
    }
    gi.traceAndDenoise(encoder, {
      depth: dummyView, normal: dummyView, velocity: dummyView,
      renderSize: [64, 64], camera: cam, sunDir: [0, 1, 0],
      sky: { zenith: [1, 1, 1], horizon: [1, 1, 1] }, ...extra,
    })
    return {
      maxHistory: temporalUniforms[12],
      minAlpha: temporalUniforms[13],
    }
  }
  return draw
}

test('steady passes alternate the far cascades and keep both history sets current', async () => {
  const draw = await recorder()
  assert.deepEqual(draw().active, [0, 1, 2])
  const bytes = 64 * 32 * 64 * 9 * 4
  for (let frame = 1; frame <= 16; frame++) {
    const { active, mips, faces } = draw()
    assert.deepEqual(active, frame % 2 ? [0, 1] : frame % 4 ? [0] : [0, 2])
    // Only the first skip after each write needs to synchronize the ping-pong sets.
    const carry = frame % 2 === 0 ? [1] : frame % 4 === 1 ? [2] : []
    const r = frame % 2, w = 1 - r
    assert.deepEqual(faces, carry.map(c => [`gi-faces-${r}`, `gi-faces-${w}`, c * bytes, c * bytes, bytes]))
    assert.deepEqual(mips, carry.flatMap(c => [0, 1, 2].map(m => [
      `gi-cas-${r}-${c}`, `gi-cas-${w}-${c}`, m, m, [64 >> m, 32 >> m, 64 >> m],
    ])))
  }
})

test('every voxelized slice reaches injection within the cadence, including across budget changes', async t => {
  t.after(() => setLightBudget(FULL_LIGHT_BUDGET))
  t.after(() => engine.off.clear())
  const draw = await recorder()
  const pending = [new Map(), new Map(), new Map()]
  const lean = lightBudgetFor({ giFarLean: true, lightsBudget: false, restirOff: false, giOff: false })
  for (let frame = 0; frame <= 160; frame++) {
    if (frame === 160) engine.off.add('giCascadeStride') // drain both queues
    const base = frame >= 19 && frame < 125 ? 16 : 8
    const shed = frame >= 30 && frame < 115
    setLightBudget(shed ? lean : FULL_LIGHT_BUDGET)
    const { active, uniforms } = draw({ amortizeStride: base })
    for (const c of [0, 1, 2]) {
      const stride = shed && c > 0 ? base * 4 : base
      for (let z = -32; z < 32; z++) {
        if ((z + frame) % stride === 0 && !pending[c].has(z)) pending[c].set(z, frame)
      }
      if (active.includes(c)) {
        const u = uniforms.get(c)
        assert.equal(u[7], frame)
        assert.equal((u[11] >> 8) & 255, stride)
        for (let z = -32; z < 32; z++) {
          const deferred = (u[56 + ((z & 63) >> 5)] >>> (z & 31)) & 1
          if (deferred || (z + frame) % stride === 0) pending[c].delete(z)
        }
      }
      for (const [z, since] of pending[c]) assert.ok(frame - since < (1 << c) - 1, `C${c} Z${z} overdue from ${since} at ${frame}`)
    }
  }
  for (const slices of pending) assert.equal(slices.size, 0)
})

test('an opened door forces all slices immediately, as do resets, and shifted slabs never wait', async () => {
  const draw = await recorder()
  draw()
  draw()
  // The draw path maps giForceFull to amortizeStride 1, including on a near-only turn.
  const edit = draw({ amortizeStride: 1 })
  assert.deepEqual(edit.active, [0, 1, 2])
  for (const c of edit.active) assert.equal((edit.uniforms.get(c)[11] >> 8) & 255, 1)
  assert.deepEqual(draw({ reset: true }).active, [0, 1, 2])
  draw()
  draw()
  assert.deepEqual(draw({ cameraPosCells: [512, 0, 0] }).active, [0, 1, 2])
})

test('demand worklists retain all three grid passes and their timestamp guard', async () => {
  const draw = await recorder()
  draw()
  draw()
  const demand = {
    depth: {}, renderSize: [64, 64],
    camera: { eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 1, aspect: 1 },
  }
  for (let i = 0; i < 4; i++) assert.deepEqual(draw({ demand }).active, [0, 1, 2])
})

test('the live ledger switch restores every dispatch and flushes pending work', async t => {
  t.after(() => engine.off.clear())
  const draw = await recorder()
  draw()
  draw()
  engine.off.add('giCascadeStride')
  for (let i = 0; i < 8; i++) {
    const { active, uniforms, faces } = draw()
    assert.deepEqual(active, [0, 1, 2])
    assert.equal(faces.length, 0)
    assert.equal(uniforms.get(2)[57], i === 0 ? 0x80808080 : 0)
  }
  engine.off.clear()
  assert.deepEqual(draw().active, [0])
})

test('dynamic lighting keeps fast gather and SVGF history while active and flushes every voxel slice after extinguish (#2883)', async () => {
  for (const stride of [8, 16]) {
    const draw = await recorder()
    const settleFrames = Math.max(70, 6 * stride + 10)
    // Settle a static scene so gather drops to 0.05 and SVGF enters 128-frame steady mode.
    for (let i = 0; i < settleFrames; i++) {
      draw({ amortizeStride: stride })
      draw.trace()
    }
    const settledInj = draw({ amortizeStride: stride })
    const settledTrace = draw.trace()
    assert.ok(Math.abs(settledInj.floatUniforms.get(0)[35] - 0.05) < 1e-4, `stride ${stride}: expected settled gatherAlpha 0.05, got ${settledInj.floatUniforms.get(0)[35]}`)
    assert.equal(settledTrace.maxHistory, 128)
    assert.ok(Math.abs(settledTrace.minAlpha - 0.0078) < 1e-5)

    // Dynamic lights (blasts, headlights, skyline, flames) run at gatherAlpha 0.55 & SVGF cap 32 without altering stride.
    for (let i = 0; i < 40; i++) {
      const inj = draw({ amortizeStride: stride, dynamicLighting: true })
      const tr = draw.trace({ dynamicLighting: true })
      assert.equal((inj.uniforms.get(0)[11] >> 8) & 255, stride, 'dynamicLighting must not alter amortizeStride')
      assert.ok(Math.abs(inj.floatUniforms.get(0)[35] - 0.55) < 1e-4, `stride ${stride}: expected dynamic gatherAlpha 0.55 at frame ${i}`)
      assert.equal(tr.maxHistory, 32)
      assert.ok(Math.abs(tr.minAlpha - 0.05) < 1e-5)
    }

    // Track per-Z-slice residual after extinguish across 4 * stride injects (4 full sweeps).
    const holdInjects = Math.max(24, 4 * stride)
    const sliceResidual = new Float64Array(stride).fill(1.0)
    for (let i = 0; i < holdInjects; i++) {
      const inj = draw({ amortizeStride: stride, dynamicLighting: false })
      const tr = draw.trace({ dynamicLighting: false })
      const alpha = inj.floatUniforms.get(0)[35]
      const injectIdx = inj.uniforms.get(0)[7]
      assert.ok(Math.abs(alpha - 0.55) < 1e-4, `stride ${stride} dark inject ${i}: expected gatherAlpha 0.55, got ${alpha}`)
      assert.equal(tr.maxHistory, 32, `stride ${stride} dark inject ${i}: expected SVGF hold cap 32`)
      assert.ok(Math.abs(tr.minAlpha - 0.05) < 1e-5)
      const slice = ((-injectIdx % stride) + stride) % stride
      sliceResidual[slice] *= (1 - alpha)
    }
    const maxResidual = Math.max(...sliceResidual)
    assert.ok(maxResidual < 0.05, `stride ${stride}: expected every voxel slice residual < 5% after ${holdInjects} injects, got ${(maxResidual * 100).toFixed(2)}%`)

    // Next inject exits SVGF hold back to 128-frame steady mode.
    draw({ amortizeStride: stride, dynamicLighting: false })
    assert.equal(draw.trace({ amortizeStride: stride, dynamicLighting: false }).maxHistory, 128, `stride ${stride}: expected return to 128-frame steady mode`)
  }
})

test('slow sun irradiance ramp and forceFull edits restart GI warmup from settled state (#2883)', async () => {
  const draw = await recorder()
  for (let i = 0; i < 70; i++) {
    draw({ sunIrradiance: [8, 8, 8] })
    draw.trace()
  }
  assert.equal(draw.trace().maxHistory, 128)

  // Slow ramp: 0.001 per channel per frame (sum 0.003 < 0.01 per-frame threshold) must still trigger warmup
  // against the last-reset reference once cumulative L1 drift exceeds 1e-2 (at inject 4).
  let triggerAt = -1
  for (let i = 1; i <= 30; i++) {
    const irr = 8 - 0.001 * i
    const inj = draw({ sunIrradiance: [irr, irr, irr] })
    if (inj.floatUniforms.get(0)[35] > 0.5) {
      triggerAt = i
      break
    }
  }
  assert.ok(triggerAt > 0 && triggerAt <= 6, `slow 0.001/frame sun ramp must reset stableInjects against reference (triggered at ${triggerAt})`)

  // Re-settle, then verify forceFull restores 0.55 gatherAlpha immediately.
  for (let i = 0; i < 70; i++) draw({ sunIrradiance: [6, 6, 6] })
  const settled = draw({ sunIrradiance: [6, 6, 6] })
  assert.ok(Math.abs(settled.floatUniforms.get(0)[35] - 0.05) < 1e-4)
  const edit = draw({ sunIrradiance: [6, 6, 6], forceFull: true, amortizeStride: 1 })
  assert.ok(Math.abs(edit.floatUniforms.get(0)[35] - 0.55) < 1e-4)
})
