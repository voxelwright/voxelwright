// Regression check for #2648 (WS3 Slice 1): lit shop/window glass panes in Cascade 0 voxel GI
// must inject area-weighted emissive radiance regardless of adjacent opaque solid wall samples
// (`solidN >= 3`), and must scan all four 20 cm depth slices along X and Z so thin panes on even
// L=1 cell boundaries are never dropped. Unlit windows, glass stock, and daylight must emit 0.
//
//   node engine/test/gi-pane.mjs
import assert from 'node:assert/strict'

const bits = new Proxy({}, { get: () => 1 })
for (const name of ['GPUBufferUsage', 'GPUTextureUsage', 'GPUShaderStage']) globalThis[name] ??= bits
globalThis.location ??= { search: '', href: 'http://localhost/' }
globalThis.GPUDevice ??= class GPUDevice {
  createBindGroupLayout(desc) { return { label: desc?.label ?? '', entries: desc?.entries ?? [] } }
  createPipelineLayout(desc) { return { label: desc?.label ?? '', bindGroupLayouts: desc?.bindGroupLayouts ?? [] } }
}

const giWorld = await import('../page/gi-world.ts')
const { GLOBALS, sunlitText } = await import('../page/march/wgsl-lib.ts')
const { EDITS, LIT_LETTERS } = await import('../page/march/config.ts')
const { DISPLAY_PANE } = await import('../page/storefront-layout.ts')

const BRICK = 2 | (18 << 8)
const LAMP = 15 | (46 << 8)
const GLASS_UNLIT = 11 | (248 << 8)
const GLASS_UPPER_UNLIT = 11 | (242 << 8)
const GLASS_UPPER_LIT = 11 | (246 << 8)
const GLASS_SHOP_WARM = 11 | (254 << 8)
const GLASS_SHOP_BRIGHT = 11 | (255 << 8)
const GLASS_RES_COOL = 11 | (253 << 8)
const GLASS_STOCK = 11 | 128 | (20 << 8)

let passed = 0
async function check(title, fn) {
  await fn()
  passed++
  console.log(`ok - ${title}`)
}

/** Captures the exact WGSL produced by `createWorldVoxelizer` on a stub WebGPU device. */
async function captureVoxelizerWgsl() {
  const captured = []
  const device = {
    createShaderModule(desc) {
      captured.push(desc.code)
      return { async getCompilationInfo() { return { messages: [] } } }
    },
    createBindGroupLayout(desc) { return { label: desc?.label ?? '' } },
    createPipelineLayout(desc) { return { label: desc?.label ?? '' } },
    async createComputePipelineAsync(desc) { return { label: desc?.label ?? '' } },
    createBuffer(desc) { return { label: desc?.label ?? '', destroy() {} } },
    createTexture(desc) {
      return {
        label: desc?.label ?? '',
        createView() { return { label: `${desc?.label ?? ''}:view` } },
        destroy() {},
      }
    },
    createBindGroup(desc) { return { label: desc?.label ?? '' } },
    queue: { writeBuffer() {}, submit() {}, async onSubmittedWorkDone() {} },
  }
  const levels = Array.from({ length: 6 }, () => ({ grid: [4, 4, 4] }))
  const world = {
    options: {},
    levels,
    stride: 64 + 2 + 16 + 1,
    farFrom: 5,
    poolBuffer: {},
    topBuffer: {},
  }
  const vox = await giWorld.createWorldVoxelizer(
    device,
    world,
    { GLOBALS, sunlitText, LIT_LETTERS, EDITS },
    { globals: {}, looks: {}, sunMap: {} },
    [8, 8, 8],
  )
  vox.destroy()
  assert.equal(captured.length, 1, 'expected exactly one voxelizer shader module')
  return captured[0]
}

/** Build a 4x4x4 L=1 leaf (bit = ix + 4*iz + 16*iy). */
function makeLeaf(fill) {
  const leaf = new Uint32Array(64)
  for (let iy = 0; iy < 4; iy++) {
    for (let iz = 0; iz < 4; iz++) {
      for (let ix = 0; ix < 4; ix++) {
        leaf[ix + 4 * iz + 16 * iy] = fill(ix, iy, iz)
      }
    }
  }
  return leaf
}

function luma(rgb) {
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]
}

await check('emitted WGSL is deterministic and preserves weighted glass emission alongside solidN >= 3u', async () => {
  const wgslA = await captureVoxelizerWgsl()
  const wgslB = await captureVoxelizerWgsl()
  assert.equal(wgslA, wgslB, 'voxelizer WGSL must be byte-identical across builds')

  // Must resolve the 4x4x4 L=1 leaf once via a single-exit helper and scan all four 20 cm slices along X and Z.
  const fnMatch = wgslA.match(/fn\s+resolveLeaf1\s*\([^)]*\)\s*->\s*Leaf1\s*\{([\s\S]*?)\n\}/)
  assert.ok(fnMatch, 'expected single-leaf helper resolveLeaf1 in gi-world.ts WGSL')
  const returnCount = (fnMatch[1].match(/\breturn\b/g) ?? []).length
  assert.equal(returnCount, 1, `resolveLeaf1 must be single-exit for Metal compile safety (found ${returnCount} returns)`)

  // Must NOT drop glass emission in an else-if behind solidN >= 3u.
  const combineMatch = wgslA.match(/let\s+glassEm\s*=\s*select\s*\(\s*vec3f\(0\.0\)\s*,\s*glassEmSum\s*\/\s*max\(f32\(glassN\),\s*8\.0\)\s*,\s*glassN\s*>\s*0u\s*\)\s*;([\s\S]*?)let\s+stuff\s*=/)
  assert.ok(combineMatch, 'expected area-weighted glassEm = glassEmSum / max(f32(glassN), 8.0) in cs_voxelize_world')
  assert.match(
    combineMatch[1],
    /if\s*\(\s*solidN\s*>=\s*3u\s*\)\s*\{[\s\S]*?emissive\s*=\s*emSum\s*\/\s*f32\(solidN\)\s*\+\s*glassEm\s*;/,
    'solidN >= 3u branch must add weighted glassEm instead of discarding glass emission',
  )
  assert.match(
    combineMatch[1],
    /else\s+if\s*\(\s*glassN\s*>\s*0u\s*\)\s*\{[\s\S]*?opacity\s*=\s*0\.9\s*;[\s\S]*?emissive\s*=\s*glassEm\s*;/,
    'standalone glass branch (solidN < 3u) must keep opacity = 0.9 and emit weighted glassEm',
  )

  // Must scan the full 16-bit (4x4 X/Z) slice mask at night and mask to 0xa0a0u in daytime (dark <= 0.08).
  assert.match(wgslA, /select\(leaf1\.lo,\s*leaf1\.hi,\s*sy\s*==\s*1\)\s*>>\s*16u\)\s*&\s*0xffffu/, 'must extract all 4x4 X/Z bits per Y slice')
  assert.match(wgslA, /if\s*\(\s*dark\s*<=\s*0\.08\s*\)\s*\{\s*sliceMask\s*&=\s*0xa0a0u\s*;/, 'daytime must restrict mixed-leaf scan to odd 2x2x2 corners')

  // Guard against WGSL reserved words used as variable/parameter identifiers in our added functions.
  assert.doesNotMatch(fnMatch[1], /\b(?:var|let)\s+(?:sample|filter|pass|cast|from|patch|half|far)\b/)
})

await check('lit glass pane with 3..8 opaque solid wall samples still injects non-zero weighted emission', () => {
  assert.equal(typeof giWorld.voxelizeCascade0Leaf, 'function', 'expected exported voxelizeCascade0Leaf CPU mirror')

  // Test solidN = 3, 4, 5, 6, 7, 8 on odd corners while a full lit shopfront pane sits at even slice ix = 0.
  const oddCoords = [
    [1, 1, 1], [3, 1, 1], [1, 1, 3], [3, 1, 3],
    [1, 3, 1], [3, 3, 1], [1, 3, 3], [3, 3, 3],
  ]
  for (let targetSolid = 3; targetSolid <= 8; targetSolid++) {
    const solidSet = new Set(oddCoords.slice(0, targetSolid).map(([x, y, z]) => `${x},${y},${z}`))
    const leaf = makeLeaf((ix, iy, iz) => {
      if (ix === 0) return GLASS_SHOP_WARM
      return solidSet.has(`${ix},${iy},${iz}`) ? BRICK : 0
    })
    const res = giWorld.voxelizeCascade0Leaf(leaf, { dark: 1.0 })
    assert.equal(res.solidN, targetSolid, `solidN=${targetSolid}`)
    assert.equal(res.opacity, 1.0, `wall remains opaque for solidN=${targetSolid}`)
    assert.equal(res.glassN, 8, `all 8 samples of full-face pane at ix=0 captured for solidN=${targetSolid}`)
    // GLASS_SHOP_WARM (ci=254): power=0.84, tint=(1.0, 0.76, 0.46), gain=1.35.
    const expectedR = 1.0 * 0.84 * 1.0 * 1.35
    const expectedG = 0.76 * 0.84 * 1.0 * 1.35
    const expectedB = 0.46 * 0.84 * 1.0 * 1.35
    assert.ok(Math.abs(res.emissive[0] - expectedR) < 1e-4, `R=${res.emissive[0]} vs ${expectedR}`)
    assert.ok(Math.abs(res.emissive[1] - expectedG) < 1e-4, `G=${res.emissive[1]} vs ${expectedG}`)
    assert.ok(Math.abs(res.emissive[2] - expectedB) < 1e-4, `B=${res.emissive[2]} vs ${expectedB}`)
    assert.ok(res.emissive[0] > res.emissive[1] && res.emissive[1] > res.emissive[2] && res.emissive[2] > 0, 'warm shop glow hue')
  }

  // Also check sealed upper-story lit window (ci=246 -> wci=252) and cool residential window (ci=253) beside 4 solid brick samples.
  const upperLeaf = makeLeaf((ix, _iy, _iz) => (ix === 2 ? GLASS_UPPER_LIT : ix === 3 ? BRICK : 0))
  const upperRes = giWorld.voxelizeCascade0Leaf(upperLeaf, { dark: 1.0 })
  assert.equal(upperRes.solidN, 4)
  assert.equal(upperRes.opacity, 1.0)
  assert.equal(upperRes.glassN, 8)
  assert.ok(luma(upperRes.emissive) > 0.5, `sealed upper lit window emits beside brick wall: ${upperRes.emissive}`)

  const coolLeaf = makeLeaf((_ix, _iy, iz) => (iz === 0 ? GLASS_RES_COOL : iz === 1 ? BRICK : 0))
  const coolRes = giWorld.voxelizeCascade0Leaf(coolLeaf, { dark: 1.0 })
  assert.equal(coolRes.solidN, 4)
  assert.equal(coolRes.opacity, 1.0)
  assert.ok(coolRes.emissive[2] > coolRes.emissive[1] && coolRes.emissive[1] > coolRes.emissive[0], 'cool residential tint preserved')
})

await check('all four 20 cm depth slices along X and Z capture thin window panes identically', () => {
  // Expected full-face bright shop window (ci=255): power=1.0, tint=(1.0, 0.84, 0.58), dark=0.9, gain=1.35.
  const dark = 0.9
  const expected = [1.0, 0.84, 0.58].map((c) => c * 1.0 * dark * 1.35)

  for (const axis of ['x', 'z']) {
    for (let slice = 0; slice < 4; slice++) {
      // 1) Standalone thin 20 cm pane at `slice`
      const solo = makeLeaf((ix, _iy, iz) => ((axis === 'x' ? ix : iz) === slice ? GLASS_SHOP_BRIGHT : 0))
      const soloRes = giWorld.voxelizeCascade0Leaf(solo, { dark })
      assert.equal(soloRes.opacity, 0.9, `solo ${axis}=${slice} opacity`)
      assert.equal(soloRes.glassN, 8, `solo ${axis}=${slice} glassN`)
      for (let c = 0; c < 3; c++) {
        assert.ok(Math.abs(soloRes.emissive[c] - expected[c]) < 1e-4, `solo ${axis}=${slice} ch${c}`)
      }

      // 2) Thin 20 cm pane at `slice` flush against a solid brick wall on an adjacent odd slice (solidN = 4)
      const wallSlice = slice === 1 ? 3 : 1
      const walled = makeLeaf((ix, _iy, iz) => {
        const d = axis === 'x' ? ix : iz
        if (d === slice) return GLASS_SHOP_BRIGHT
        if (d === wallSlice) return BRICK
        return 0
      })
      const walledRes = giWorld.voxelizeCascade0Leaf(walled, { dark })
      assert.equal(walledRes.solidN, 4, `walled ${axis}=${slice} solidN`)
      assert.equal(walledRes.opacity, 1.0, `walled ${axis}=${slice} stays opaque`)
      assert.equal(walledRes.glassN, 8, `walled ${axis}=${slice} glassN`)
      for (let c = 0; c < 3; c++) {
        assert.ok(Math.abs(walledRes.emissive[c] - expected[c]) < 1e-4, `walled ${axis}=${slice} ch${c}`)
      }
    }
  }
})

await check('glass emission scales with lit glass sample coverage and caps at 1x on thick/uniform glass', () => {
  const dark = 1.0
  const baseR = 1.0 * 1.0 * dark * 1.35

  // Quarter-face corner (2 samples: ix=0, iy=3, iz=0..1) + solid brick frame/sill (solidN=6)
  const quarter = makeLeaf((ix, iy, iz) => (ix === 0 && iy === 3 && iz < 2 ? GLASS_SHOP_BRIGHT : ix === 1 || iy === 1 ? BRICK : 0))
  const qRes = giWorld.voxelizeCascade0Leaf(quarter, { dark })
  assert.equal(qRes.glassN, 2)
  assert.ok(qRes.solidN >= 3)
  assert.ok(Math.abs(qRes.emissive[0] - baseR * 0.25) < 1e-4, `quarter weight: ${qRes.emissive[0]}`)

  // Half-face above brick sill (4 samples: ix=2, iy=3, iz=0..3) + brick sill & wall (solidN >= 4)
  const half = makeLeaf((ix, iy, _iz) => (ix === 2 && iy === 3 ? GLASS_SHOP_BRIGHT : iy <= 1 ? BRICK : 0))
  const hRes = giWorld.voxelizeCascade0Leaf(half, { dark })
  assert.equal(hRes.glassN, 4)
  assert.ok(hRes.solidN >= 3)
  assert.ok(Math.abs(hRes.emissive[0] - baseR * 0.5) < 1e-4, `half weight: ${hRes.emissive[0]}`)

  // Double-thick glass (16 samples: ix=0 and ix=1) and uniform glass leaf (32 samples) both cap at 1.0x
  const dbl = makeLeaf((ix) => (ix <= 1 ? GLASS_SHOP_BRIGHT : 0))
  const dRes = giWorld.voxelizeCascade0Leaf(dbl, { dark })
  assert.equal(dRes.glassN, 16)
  assert.ok(Math.abs(dRes.emissive[0] - baseR) < 1e-4, `double-thick capped at 1x: ${dRes.emissive[0]}`)

  const uniform = makeLeaf(() => GLASS_SHOP_BRIGHT)
  const uRes = giWorld.voxelizeCascade0Leaf(uniform, { dark })
  assert.equal(uRes.glassN, 32)
  assert.ok(Math.abs(uRes.emissive[0] - baseR) < 1e-4, `uniform capped at 1x: ${uRes.emissive[0]}`)

  // Mixed wall + lamp + lit glass adds lamp and glass radiance cleanly.
  const mixed = makeLeaf((ix, iy, iz) => {
    if (ix === 0) return GLASS_SHOP_WARM
    if (ix === 1 && iy === 1 && iz === 1) return LAMP
    if (ix === 1) return BRICK
    return 0
  })
  const mRes = giWorld.voxelizeCascade0Leaf(mixed, { dark: 1.0 })
  assert.equal(mRes.solidN, 4)
  assert.equal(mRes.glassN, 8)
  const lampOnlyR = (1.0 * 4.2 * 1.0) / 4
  const glassOnlyR = 1.0 * 0.84 * 1.0 * 1.35
  assert.ok(Math.abs(mRes.emissive[0] - (lampOnlyR + glassOnlyR)) < 1e-4, `lamp + glass additive: ${mRes.emissive[0]}`)
})

await check('unlit/dark windows, display stock, opaque walls, and daylight emit strictly 0', () => {
  // Unlit ground glass, unlit sealed upper glass, display pane, and stock glass (when stock filtering is on).
  for (const [label, kind, stock] of [
    ['unlit ground (ci=248)', GLASS_UNLIT, false],
    ['unlit upper (ci=242)', GLASS_UPPER_UNLIT, false],
    ['DISPLAY_PANE', DISPLAY_PANE, true],
    ['glass stock', GLASS_STOCK, true],
  ]) {
    const solo = makeLeaf((ix) => (ix === 0 ? kind : 0))
    const soloRes = giWorld.voxelizeCascade0Leaf(solo, { dark: 1.0, stock })
    assert.equal(soloRes.opacity, 0.0, `${label} solo stays transparent`)
    assert.deepEqual(soloRes.emissive, [0, 0, 0], `${label} solo emits 0`)

    const walled = makeLeaf((ix) => (ix === 0 ? kind : ix === 1 ? BRICK : 0))
    const walledRes = giWorld.voxelizeCascade0Leaf(walled, { dark: 1.0, stock })
    assert.equal(walledRes.opacity, 1.0, `${label} walled stays opaque`)
    assert.deepEqual(walledRes.emissive, [0, 0, 0], `${label} walled emits 0`)
  }

  // Daylight (dark <= 0.08): even lit window codes must stay 0 emission and transparent when standalone.
  for (const dark of [0.0, 0.08]) {
    const soloLit = makeLeaf((ix) => (ix === 0 ? GLASS_SHOP_BRIGHT : 0))
    const sRes = giWorld.voxelizeCascade0Leaf(soloLit, { dark })
    assert.equal(sRes.opacity, 0.0, `daylight dark=${dark} solo glass stays transparent for rooms-gi`)
    assert.deepEqual(sRes.emissive, [0, 0, 0], `daylight dark=${dark} solo glass emits 0`)

    const wallLit = makeLeaf((ix) => (ix === 0 ? GLASS_SHOP_BRIGHT : ix === 1 ? BRICK : 0))
    const wRes = giWorld.voxelizeCascade0Leaf(wallLit, { dark })
    assert.equal(wRes.opacity, 1.0, `daylight dark=${dark} wall stays opaque`)
    assert.deepEqual(wRes.emissive, [0, 0, 0], `daylight dark=${dark} wall+glass emits 0`)
  }

  // Pure opaque brick wall with zero glass emits 0 and keeps opacity 1.0.
  const wallOnly = makeLeaf((ix) => (ix === 1 ? BRICK : 0))
  const wallRes = giWorld.voxelizeCascade0Leaf(wallOnly, { dark: 1.0 })
  assert.equal(wallRes.opacity, 1.0)
  assert.deepEqual(wallRes.emissive, [0, 0, 0])
})

console.log(`gi-pane: ${passed} checks passed`)
