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
  const device = {
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createComputePipelineAsync: async d => d,
    createBindGroupLayout: d => d, createPipelineLayout: d => d, createBindGroup: d => d,
    createSampler: d => d, createBuffer: d => d, createTexture: d => ({ ...d, createView: () => ({}) }),
    queue: {
      writeTexture() {},
      writeBuffer(buffer, offset, data) {
        if (buffer.label.startsWith('gi-inject-ubo-')) uniforms.set(Number(buffer.label.at(-1)), new Uint32Array(data.slice(0)))
      },
    },
  }
  const gi = await createVoxelGI(device)
  const source = { originCells: [0, 0, 0], voxelCells: 8, size: [64, 32, 64], albedoOpacity: {}, emissiveSun: {} }
  const input = {
    cameraPosCells: [0, 0, 0], source, sunDir: [0, 1, 0], sunIrradiance: [1, 1, 1],
    sky: { zenith: [1, 1, 1], horizon: [1, 1, 1] }, amortizeStride: 8,
  }
  return (extra = {}) => {
    const passes = [], mips = [], faces = []
    uniforms.clear()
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
    return { active, mips, faces, uniforms }
  }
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
