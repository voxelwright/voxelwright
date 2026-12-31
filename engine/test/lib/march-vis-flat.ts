// Offline guards for #2855. Run from march-vis-opt alongside its Naga
// variants and stub-device checks of the actual pipeline constants.
import assert from 'node:assert/strict'
import test from 'node:test'

export function checkFlatVisibility(fn: (name: string) => string, behind: string) {
  test('only the whole edge pipeline decodes restarts, including those forwarded from coarse', () => {
    assert.match(fn('cs_vis_edges'), /!PANES_LATER && \(edgeArgsRO.count & TAKEN_UP\) != 0u/)
    assert.match(fn('cs_vis_coarse'), /vec4u\(paneAsk, 0u, VIS_UNKNOWN\)/)
    assert.match(fn('cs_vis_walls'), /vec4u\(0u, 0u, 0u, VIS_UNKNOWN\)/)
    const flat = fn('cs_vis_flat')
    assert.match(flat, /v0.w == VIS_UNKNOWN[\s\S]*if \(v0.x != 0u\)[\s\S]*atomicAdd\(&laterRW.goCount, 1u\)/)
    assert.match(flat, /laterRW.list\[most - 1u - i \* 2u\] = px.x \| \(px.y << 13u\) \| \(\(v0.x\) << 26u\)/)
    assert.match(flat, /laterRW.list\[most - 2u - i \* 2u\] = v0.y;[\s\S]*else \{ needEdge = true; \}/)
  })

  test('the first brick must actually hit a wall and fine geometry cannot use a coarse plane', () => {
    const flat = fn('cs_vis_flat')
    const wall = fn('flatBrickWall')
    assert.match(flat, /!anyFine && f00 != 0u/)
    assert.match(flat, /!anyFine && !resolved && !doFlatStore/)
    assert.match(flat, /let start = beamMinAt\(px\);[\s\S]*flatBrickWall\(rd, start\);\s*if \(hit.kind != 0u\)/)
    assert.match(wall, /limit < 0.9 \* reach/)
    assert.match(wall, /top\[FADE_BASE .*\] == 0u/)
    assert.match(wall, /t > start && t < min\(limit, m.leave\)/)
    assert.match(wall, /if \(has\(pool\[leaf\], pool\[leaf \+ 1u\], at\)\)/)
    assert.match(wall, /finerOn\(g.eye, rd, hit, leaf,[\s\S]*hit.kind = f.kind;\s*hit.t = f.t;\s*hit.n = f.n;\s*hit.cell = finerCell/)
    assert.doesNotMatch(behind, /flatBrickWall\(/)
  })

  test('open water needs a clear column and the exact orSea level, even across cascade seams', () => {
    const water = fn('flatSeaClear')
    const flat = fn('cs_vis_flat')
    assert.match(water, /reachOf\(L\)/)
    assert.match(water, /any\(hi >= sec \* 64.0 \+ 63.99\)/)
    assert.match(water, /roofY <= \(g.sea - r.boxMin.y\) \* scale && down >=/)
    assert.match(flat, /orSea\(g.eye, rd, miss, 0u\)[\s\S]*start < sea.t && flatSeaClear\(rd, start, sea.t\)[\s\S]*packVis0W\(5u, sea.level, 3u/)
    assert.doesNotMatch(behind, /flatSeaClear\(rd, start, sea.t\)/)
  })

  test('road heights and cross-brick occupancy each use one probe site', () => {
    assert.equal(fn('flatProbePair').match(/\bsolidAt\(/g)?.length, 1)
    const flat = fn('cs_vis_flat')
    assert.equal(flat.match(/\bflatProbePair\(/g)?.length, 3)
    assert.match(flat, /probe.x != 0u \|\| hitY == localMinY\) \{ break; \}\s*hitY--;/)
  })
}
