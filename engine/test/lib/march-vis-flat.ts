// Offline guards for #2855. Run from march-vis-opt alongside its Naga
// variants and stub-device checks of the actual pipeline constants.
import assert from 'node:assert/strict'
import test from 'node:test'

export function checkFlatVisibility(fn: (name: string) => string, behind: string) {
  test('only pane requests bypass the edge walk after coarse reset', () => {
    assert.match(fn('cs_vis_edges'), /!PANES_LATER && \(edgeArgsRO.count & TAKEN_UP\) != 0u/)
    assert.match(fn('cs_vis_coarse'), /vec4u\(paneAsk, 0u, VIS_UNKNOWN\)/)
    assert.match(fn('cs_vis_walls'), /vec4u\(0u, 0u, 0u, VIS_UNKNOWN\)/)
    const flat = fn('cs_vis_flat')
    assert.match(flat, /v0.w == VIS_UNKNOWN[\s\S]*if \(v0.x != 0u\)[\s\S]*atomicAdd\(&laterRW.goCount, 1u\)/)
    assert.match(flat, /laterRW.list\[most - 1u - i \* 2u\] = px.x \| \(px.y << 13u\) \| \(\(v0.x\) << 26u\)/)
    assert.match(flat, /laterRW.list\[most - 2u - i \* 2u\] = v0.y;[\s\S]*else \{ needEdge = true; \}/)
  })

  test('fine walls and ambiguous open water stay with the edge walk', () => {
    const flat = fn('cs_vis_flat')
    assert.match(flat, /else if \(!anyPane && !anyFine\)/)
    assert.doesNotMatch(flat + behind, /flatBrickWall|flatSeaClear/)
  })

  test('early far rejection stays before the dither band for either reach', () => {
    assert.match(fn('pastFar'), /met < shortest - 0.1 \* shortest/)
    assert.match(fn('handoverBand'), /min\(500.0, reach \* 0.1\)/)
    for (const wide of [0, 200, 499, 500, 1000, 5000, 50000]) {
      for (const wedge of [0, 1, 499, 500, 1000, 6000]) {
        const shortest = Math.min(wide, wedge)
        for (const reach of [wide, shortest]) {
          const half = reach < 500 ? 0 : Math.min(500, 0.1 * reach)
          assert.ok(shortest - 0.1 * shortest <= reach - half)
        }
      }
    }
  })

  test('each edge mask covers exactly four columns, with no stale bits on partial tiles', () => {
    const flat = fn('cs_vis_flat'), edge = fn('cs_vis_edges')
    assert.match(flat, /let mIdx = lid.x \* 8u \+ lid.y;/)
    assert.match(flat, /edgeListRW\[slot\] = m0;[\s\S]*edgeListRW\[slot \+ 1u\] = m1;[\s\S]*if \(n != 0u\)/)
    assert.match(edge, /vec2u\(m >> 3u, m & 7u\)/)
    assert.match(edge, /if \(col \* 4u >= tp.onlyRect.z\) \{ return; \}/)
    for (const [w, h] of [[1, 1], [1, 9], [4, 8], [5, 9], [8, 8], [9, 17], [16, 15], [3384, 1289], [3840, 1500]]) {
      const cols = Math.ceil(w / 4)
      const words = cols * Math.ceil(h / 8)
      assert.ok(words <= w * h)
      const masks = new Uint32Array(words).fill(0xffffffff)
      const want = new Uint8Array(w * h)
      for (let ty = 0; ty < h; ty += 8) for (let tx = 0; tx < w; tx += 8) {
        const slot = (ty >> 3) * cols + (tx >> 2)
        const tile = [0, 0]
        for (let x = 0; x < 8 && tx + x < w; x++) for (let y = 0; y < 8 && ty + y < h; y++) {
          const px = (ty + y) * w + tx + x
          if (tx === 0 || (tx > 8 && px % 7 === 0)) {
            want[px] = 1
            const bit = x * 8 + y
            tile[bit >> 5] |= 1 << (bit & 31)
          }
        }
        masks[slot] = tile[0]
        if (tx + 4 < w) masks[slot + 1] = tile[1]
      }
      for (let slot = 0; slot < words; slot++) for (let i = 0; i < 32; i++) {
        if (!(masks[slot] & (1 << i))) continue
        const x = (slot % cols) * 4 + (i >> 3), y = Math.floor(slot / cols) * 8 + (i & 7)
        assert.ok(x < w && y < h)
        want[y * w + x]--
      }
      assert.ok(want.every(n => n === 0))
    }
  })

  test('road heights and cross-brick occupancy each use one probe site', () => {
    assert.equal(fn('flatProbePair').match(/\bsolidAt\(/g)?.length, 1)
    const flat = fn('cs_vis_flat')
    assert.equal(flat.match(/\bflatProbePair\(/g)?.length, 3)
    assert.match(flat, /probe.x != 0u \|\| hitY == localMinY\) \{ break; \}\s*hitY--;/)
  })
}
