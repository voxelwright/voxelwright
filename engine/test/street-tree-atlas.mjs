// CPU unit tests for procedural PBR street-tree texture atlas (#2647).
// Verifies deterministic synthesis, Castano coverage-preserving mip alpha across levels,
// unit tangent-space normals, clean non-bleeding tile gutter margins, seamless periodic tiling
// on bark/soil/concrete, GPU upload + teardown, and phone/desktop memory caps.
//
//   node --test engine/test/street-tree-atlas.mjs
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildStreetTreeAtlasData,
  createStreetTreeAtlas,
  TREE_ALPHA_CUTOFF,
  TREE_ATLAS_COLS,
  TREE_ATLAS_GUTTER_FRAC,
  TREE_ATLAS_ROWS,
  TREE_ATLAS_SIZES,
  TREE_ATLAS_TILE,
  TREE_ATLAS_TILE_COUNT,
} from '../page/street-tree-atlas.ts'

globalThis.GPUTextureUsage ??= {
  COPY_SRC: 1,
  COPY_DST: 2,
  TEXTURE_BINDING: 4,
  STORAGE_BINDING: 8,
  RENDER_ATTACHMENT: 16,
}

function tileCoverage(mip, tileIdx) {
  const tw = mip.width / TREE_ATLAS_COLS
  const th = mip.height / TREE_ATLAS_ROWS
  const x0 = (tileIdx & 3) * tw
  const y0 = (tileIdx >> 2) * th
  const gx = Math.floor(tw * TREE_ATLAS_GUTTER_FRAC)
  const gy = Math.floor(th * TREE_ATLAS_GUTTER_FRAC)
  const ix0 = x0 + gx, ix1 = Math.max(ix0 + 1, x0 + tw - gx)
  const iy0 = y0 + gy, iy1 = Math.max(iy0 + 1, y0 + th - gy)
  const thresh = TREE_ALPHA_CUTOFF * 255
  let pass = 0
  let total = 0
  for (let y = iy0; y < iy1; y++) {
    for (let x = ix0; x < ix1; x++) {
      if (mip.albedo[(y * mip.width + x) * 4 + 3] >= thresh) pass++
      total++
    }
  }
  return total > 0 ? pass / total : 0
}

test('deterministic 512 and 256 PBR tree atlases build cleanly with valid normals, coverage-preserving mips, and clean tile gutters', (t) => {
  assert.equal(TREE_ATLAS_TILE_COUNT, 8)
  assert.deepEqual(TREE_ATLAS_SIZES, { desktop: 512, phone: 256 })

  for (const tier of ['phone', 'desktop']) {
    const size = TREE_ATLAS_SIZES[tier]
    const t0 = performance.now()
    const data = buildStreetTreeAtlasData(size)
    const elapsedMs = performance.now() - t0
    t.diagnostic(`${tier} (${size}x${size}): built ${data.mipCount} mips (${(data.totalBytes / 1024).toFixed(1)} KB) in ${elapsedMs.toFixed(2)} ms`)

    assert.equal(data.size, size)
    assert.equal(data.mipCount, Math.log2(size) + 1)
    assert.equal(data.mips.length, data.mipCount)

    // Determinism: repeated call returns byte-identical data.
    const again = buildStreetTreeAtlasData(size)
    assert.equal(again.mips[0].albedo.byteLength, data.mips[0].albedo.byteLength)
    assert.deepEqual(again.mips[0].albedo, data.mips[0].albedo)
    assert.deepEqual(again.mips[0].normRough, data.mips[0].normRough)

    // Phone atlas fits well inside the 1.6 MB total phone tree GPU budget (~700 KB for both 256x256 mipmapped textures).
    if (tier === 'phone') assert.ok(data.totalBytes <= 720_000, `phone atlas bytes ${data.totalBytes} > 720 KB`)
    if (tier === 'desktop') assert.ok(data.totalBytes <= 2_900_000, `desktop atlas bytes ${data.totalBytes} > 2.9 MB`)

    // Every mip has exact byte lengths, finite bytes, and valid tangent-space normals (nx^2 + ny^2 <= 1).
    for (let m = 0; m < data.mipCount; m++) {
      const mip = data.mips[m]
      const expectedW = Math.max(1, size >> m)
      assert.equal(mip.width, expectedW)
      assert.equal(mip.height, expectedW)
      assert.equal(mip.albedo.byteLength, expectedW * expectedW * 4)
      assert.equal(mip.normRough.byteLength, expectedW * expectedW * 4)

      for (let i = 0; i < mip.normRough.length; i += 4) {
        const nx = mip.normRough[i] / 127.5 - 1
        const ny = mip.normRough[i + 1] / 127.5 - 1
        const len2 = nx * nx + ny * ny
        assert.ok(Number.isFinite(len2) && len2 <= 1.02, `invalid tangent normal at mip ${m} idx ${i}: len2=${len2}`)
      }
    }

    const mip0 = data.mips[0]
    const tw0 = size / TREE_ATLAS_COLS
    const th0 = size / TREE_ATLAS_ROWS

    // Foliage tiles 0..4: non-trivial botanical alpha silhouette + clean transparent outer border + coverage preserved across mips 1..3.
    for (const name of ['broadleaf', 'ficus', 'gum', 'cypress', 'palm']) {
      const idx = TREE_ATLAS_TILE[name]
      const cov0 = data.foliageCoverage[idx]
      assert.ok(cov0 >= 0.22 && cov0 <= 0.85, `${tier} ${name} mip0 coverage ${cov0.toFixed(3)} out of botanical range [0.22, 0.85]`)

      // Outer 1-pixel ring around each foliage tile must have alpha == 0 so tiles never bleed into neighbours.
      const x0 = (idx & 3) * tw0
      const y0 = (idx >> 2) * th0
      for (let x = 0; x < tw0; x++) {
        assert.equal(mip0.albedo[(y0 * size + (x0 + x)) * 4 + 3], 0, `${tier} ${name} top border alpha must be 0`)
        assert.equal(mip0.albedo[((y0 + th0 - 1) * size + (x0 + x)) * 4 + 3], 0, `${tier} ${name} bottom border alpha must be 0`)
      }
      for (let y = 0; y < th0; y++) {
        assert.equal(mip0.albedo[((y0 + y) * size + x0) * 4 + 3], 0, `${tier} ${name} left border alpha must be 0`)
        assert.equal(mip0.albedo[((y0 + y) * size + (x0 + tw0 - 1)) * 4 + 3], 0, `${tier} ${name} right border alpha must be 0`)
      }

      // Coverage-preserving mips: mips 1..3 stay within reasonable tolerance of mip 0 (never thinning out to zero).
      for (let m = 1; m <= 3; m++) {
        const covM = tileCoverage(data.mips[m], idx)
        assert.ok(
          covM >= cov0 * 0.72 && covM <= Math.min(0.98, cov0 * 1.35),
          `${tier} ${name} mip ${m} coverage ${covM.toFixed(3)} drifted from mip0 ${cov0.toFixed(3)}`,
        )
      }

      // Regression guard: foliage tiles 0..3 must have ZERO painted bright reddish-brown twig stickers.
      if (idx <= TREE_ATLAS_TILE.cypress) {
        let brownPixels = 0
        for (let ly = 0; ly < th0; ly++) {
          for (let lx = 0; lx < tw0; lx++) {
            const o = ((y0 + ly) * size + (x0 + lx)) * 4
            if (mip0.albedo[o + 3] < 115) continue
            const r = mip0.albedo[o], g = mip0.albedo[o + 1], b = mip0.albedo[o + 2]
            if (r > g * 1.15 && g > b * 1.15) brownPixels++
          }
        }
        assert.equal(brownPixels, 0, `${tier} ${name} must contain zero reddish-brown painted twigs (found ${brownPixels} px)`)
      }
    }

    // Opaque repeating tiles 5..7 (bark, soil, concrete): full alpha == 255, real normal relief, and periodic wrapped gutter.
    for (const name of ['bark', 'soil', 'concrete']) {
      const idx = TREE_ATLAS_TILE[name]
      const x0 = (idx & 3) * tw0
      const y0 = (idx >> 2) * th0
      const gx = Math.max(1, Math.round(tw0 * TREE_ATLAS_GUTTER_FRAC))
      const gy = Math.max(1, Math.round(th0 * TREE_ATLAS_GUTTER_FRAC))
      const iw = tw0 - 2 * gx
      const ih = th0 - 2 * gy
      let maxNormalSlope = 0
      let sumLum = 0
      for (let ly = 0; ly < th0; ly++) {
        for (let lx = 0; lx < tw0; lx++) {
          const o = ((y0 + ly) * size + (x0 + lx)) * 4
          assert.equal(mip0.albedo[o + 3], 255, `${tier} ${name} opaque tile must have alpha == 255`)
          sumLum += 0.2126 * mip0.albedo[o] + 0.7152 * mip0.albedo[o + 1] + 0.0722 * mip0.albedo[o + 2]
          const nx = mip0.normRough[o] / 127.5 - 1
          const ny = mip0.normRough[o + 1] / 127.5 - 1
          maxNormalSlope = Math.max(maxNormalSlope, Math.hypot(nx, ny))
        }
      }
      const meanLum = sumLum / (tw0 * th0)
      if (name === 'concrete') {
        assert.ok(meanLum >= 145 && meanLum <= 185, `${tier} concrete rim should read light weathered concrete (mean sRGB=${meanLum.toFixed(1)})`)
      } else if (name === 'soil') {
        assert.ok(meanLum >= 82 && meanLum <= 135, `${tier} tree-well soil should read rich dark loam, not crushed black (mean sRGB=${meanLum.toFixed(1)})`)
      }
      assert.ok(maxNormalSlope > 0.12, `${tier} ${name} normal map should have tactile relief (maxSlope=${maxNormalSlope.toFixed(3)})`)

      // Verify periodic gutter wrap: left gutter col matches right inner edge, top gutter row matches bottom inner edge.
      for (let ly = gy; ly < gy + ih; ly += 7) {
        const leftGutter = ((y0 + ly) * size + (x0 + gx - 1)) * 4
        const rightInner = ((y0 + ly) * size + (x0 + gx + iw - 1)) * 4
        assert.equal(mip0.albedo[leftGutter], mip0.albedo[rightInner], `${tier} ${name} horizontal gutter must wrap seamlessly`)
      }
      for (let lx = gx; lx < gx + iw; lx += 7) {
        const topGutter = ((y0 + gy - 1) * size + (x0 + lx)) * 4
        const botInner = ((y0 + gy + ih - 1) * size + (x0 + lx)) * 4
        assert.equal(mip0.albedo[topGutter], mip0.albedo[botInner], `${tier} ${name} vertical gutter must wrap seamlessly`)
      }
    }
  }
})

test('createStreetTreeAtlas uploads every mip level of both textures and destroys them cleanly', () => {
  const textures = []
  const writes = []
  const samplers = []
  const device = {
    createTexture(desc) {
      const tex = {
        label: desc.label,
        size: desc.size,
        mipLevelCount: desc.mipLevelCount,
        format: desc.format,
        destroyed: false,
        createView(v) { return { label: v?.label ?? desc.label } },
        destroy() { this.destroyed = true },
      }
      textures.push(tex)
      return tex
    },
    createSampler(desc) { samplers.push(desc); return desc },
    queue: {
      writeTexture(dst, data, layout, extent) {
        writes.push({ label: dst.texture.label, mipLevel: dst.mipLevel, bytes: data.byteLength, extent })
      },
    },
  }

  const atlas = createStreetTreeAtlas(device, 'desktop')
  assert.equal(atlas.size, 512)
  assert.equal(atlas.mipCount, 10)
  assert.equal(textures.length, 2)
  assert.equal(writes.length, 20)
  assert.equal(samplers.length, 1)
  assert.equal(samplers[0].maxAnisotropy, 4)
  assert.equal(samplers[0].mipmapFilter, 'linear')

  atlas.destroy()
  atlas.destroy()
  assert.ok(textures.every((tex) => tex.destroyed))
})

test('palm tile tapers cleanly inside the gutter with zero opaque tip-border band and no pale tip highlight across mips 0..2', () => {
  for (const tier of ['desktop', 'phone']) {
    const size = TREE_ATLAS_SIZES[tier]
    const data = buildStreetTreeAtlasData(size)
    const tileIdx = TREE_ATLAS_TILE.palm

    for (let m = 0; m <= 2; m++) {
      const mip = data.mips[m]
      const tw = mip.width / TREE_ATLAS_COLS
      const th = mip.height / TREE_ATLAS_ROWS
      const x0 = (tileIdx & 3) * tw
      const y0 = (tileIdx >> 2) * th
      const gx = Math.floor(tw * TREE_ATLAS_GUTTER_FRAC)
      const gy = Math.floor(th * TREE_ATLAS_GUTTER_FRAC)

      // Strict transparent margin inside the gutter on all 4 sides (>= 2 texels at mip 0, >= 1 texel at mip 1..2).
      const marginY = m === 0 ? 2 : (tier === 'desktop' && m === 1 ? 2 : 1)
      const marginX = m === 0 ? 2 : 1
      for (let dy = 0; dy < marginY; dy++) {
        for (let lx = 0; lx < tw; lx++) {
          const topA = mip.albedo[((y0 + gy + dy) * mip.width + (x0 + lx)) * 4 + 3]
          const botA = mip.albedo[((y0 + th - 1 - gy - dy) * mip.width + (x0 + lx)) * 4 + 3]
          assert.equal(topA, 0, `${tier} mip ${m}: palm top inner margin row ${gy + dy} must have alpha === 0 (got ${topA} at lx=${lx})`)
          assert.equal(botA, 0, `${tier} mip ${m}: palm tip inner margin row ${th - 1 - gy - dy} must have alpha === 0 (got ${botA} at lx=${lx})`)
        }
      }
      for (let dx = 0; dx < marginX; dx++) {
        for (let ly = 0; ly < th; ly++) {
          const leftA = mip.albedo[((y0 + ly) * mip.width + (x0 + gx + dx)) * 4 + 3]
          const rightA = mip.albedo[((y0 + ly) * mip.width + (x0 + tw - 1 - gx - dx)) * 4 + 3]
          assert.equal(leftA, 0, `${tier} mip ${m}: palm left inner margin col ${gx + dx} must have alpha === 0 (got ${leftA} at ly=${ly})`)
          assert.equal(rightA, 0, `${tier} mip ${m}: palm right inner margin col ${tw - 1 - gx - dx} must have alpha === 0 (got ${rightA} at ly=${ly})`)
        }
      }

      // Inspect the outer tip band (localV >= 0.78): no bleached pale band and clean pointed taper.
      const innerH = th - 2 * gy
      const tipStartY = gy + Math.floor(innerH * 0.78)
      const midStartY = gy + Math.floor(innerH * 0.35)
      const midEndY = gy + Math.floor(innerH * 0.65)
      const thresh = TREE_ALPHA_CUTOFF * 255
      let maxTipLum = 0
      let sumTipLum = 0
      let tipCount = 0
      let maxMidRowWidth = 0
      let lastOccupiedWidth = 0
      for (let ly = midStartY; ly < midEndY; ly++) {
        let rowPass = 0
        for (let lx = gx; lx < tw - gx; lx++) {
          if (mip.albedo[((y0 + ly) * mip.width + (x0 + lx)) * 4 + 3] >= thresh) rowPass++
        }
        if (rowPass > maxMidRowWidth) maxMidRowWidth = rowPass
      }
      for (let ly = tipStartY; ly < th - gy; ly++) {
        let rowPass = 0
        for (let lx = gx; lx < tw - gx; lx++) {
          const o = ((y0 + ly) * mip.width + (x0 + lx)) * 4
          if (mip.albedo[o + 3] < thresh) continue
          rowPass++
          const lum = 0.2126 * mip.albedo[o] + 0.7152 * mip.albedo[o + 1] + 0.0722 * mip.albedo[o + 2]
          if (lum > maxTipLum) maxTipLum = lum
          sumTipLum += lum
          tipCount++
        }
        if (rowPass > 0) lastOccupiedWidth = rowPass
      }
      assert.ok(tipCount > 0, `${tier} mip ${m}: palm tip region must contain real foliage`)
      const meanTipLum = sumTipLum / tipCount
      assert.ok(
        maxTipLum <= 228,
        `${tier} mip ${m}: palm tip must have zero pale cut-end band (maxTipLum=${maxTipLum.toFixed(1)} > 228)`,
      )
      assert.ok(
        meanTipLum <= 212,
        `${tier} mip ${m}: palm tip mean luminance should stay deep botanical green (meanTipLum=${meanTipLum.toFixed(1)} > 212)`,
      )
      if (m <= 1) {
        assert.ok(
          lastOccupiedWidth <= Math.max(4, Math.floor(maxMidRowWidth * 0.38)),
          `${tier} mip ${m}: palm tip must taper to crisp pointed tips, not a flat horizontal slab (lastRow=${lastOccupiedWidth}, midMax=${maxMidRowWidth})`,
        )
      }
    }
  }
})
