// The coarse-edge rule of the surface mask's trim stays on the sill (#584, the Steiner rocker).
//
// `MASK_EDGE_COARSE` makes trim along a chart edge follow the coarse faces, not the texture's ragged line, which
// cleaned the Steiner's rocker. Applied to every chart edge it also redrew the wheel arches, the side intake's
// outline and the nose, and gave the steiner a white rim round its intake. This compares the trim with and without
// the rule on a car-shaped chart set and fails when any texel the rule changed lies outside the sill band.
//
//   node test/sill-edge-rule.mjs
//
// The real Steiner read 955 changed texels, all in the band, against 7064 (6109 outside it) for the every-edge rule.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { maskChartDistance, maskTrim, sillBand } from '../sf/hero-atlas.mjs'

const SIDE = 128
/** A car 100 cells long and 50 tall; wheels of radius 8 at x 20 and x 80, so the sill runs x 29.6..70.4 under y 9. */
const SIZE = [100, 50, 40]
const WELLS = [{ x: 20, y: 8, r: 8 }, { x: 80, y: 8, r: 8 }]

/**
 * A side chart as the mask sees it, one pixel a cell, x along the car, y up from row `SIDE - 1`. Its lower edge is
 * the sill (y 6) with an arch notch at each wheel and a window-shaped hole (the side intake) above the sill, so the
 * chart has edges at the sill, round the arches and round the intake. The texture draws every edge as a dark line
 * that changes every 6 px and the labels follow the coarse faces, as on the steiner.
 */
function sideChart() {
  const chart = new Int32Array(SIDE * SIDE).fill(-1)
  const pixels = [], position = new Map()
  const archTop = (x) => {
    for (const w of WELLS) { const dx = Math.abs(x - w.x); if (dx < w.r + 4) return 6 + Math.sqrt(Math.max(0, (w.r + 4) ** 2 - dx ** 2)) * 1.6 }
    return 6
  }
  for (let row = 0; row < SIDE; row++) for (let x = 0; x < SIZE[0]; x++) {
    const y = SIDE - 1 - row
    if (y < archTop(x) || y > 44) continue
    if (x >= 40 && x < 60 && y >= 24 && y < 34) continue
    const i = row * SIDE + x
    chart[i] = 0
    pixels.push(i)
    position.set(i, [x, y])
  }
  const lum = new Float32Array(SIDE * SIDE).fill(NaN)
  const trimLabel = new Uint8Array(SIDE * SIDE), coarseTrim = new Uint8Array(SIDE * SIDE)
  const edge = maskChartDistance({ side: SIDE, pixels, chart, seed: () => false, max: 8, outside: true })
  for (const i of pixels) {
    const x = i % SIDE, thick = [1, 5, 2, 4][Math.floor(x / 6) % 4]
    lum[i] = edge[i] <= thick ? 25 : 232
    trimLabel[i] = coarseTrim[i] = edge[i] <= 2 ? 1 : 0
  }
  return { side: SIDE, chart, pixels, lum, trimLabel, coarseTrim, position }
}

/** The pixels whose trim the edge rule changed (`coarseEdge` against none) that lie outside the sill band. */
function edgeRuleTrespass({ side, chart, pixels, lum, trimLabel, coarseTrim, position }, coarseEdge, inBand) {
  const without = maskTrim({ side, chart, pixels, lum, trimLabel })
  const withRule = maskTrim({ side, chart, pixels, lum, trimLabel, coarseTrim, coarseEdge })
  const changed = pixels.filter((i) => !Number.isNaN(lum[i]) && Math.abs(without[i] - withRule[i]) > 0.02)
  return { changed: changed.length, outside: changed.filter((i) => !inBand(...position.get(i))).length }
}

test('the sill band is the lower edge between the arches', () => {
  const band = sillBand({ wells: WELLS, size: SIZE })
  assert.equal(band(50, 6), true, 'mid-sill')
  assert.equal(band(50, 8.9), true, 'the top of the band')
  assert.equal(band(50, 9.5), false, 'above the sill: the intake and the door')
  assert.equal(band(25, 6), false, 'under the front arch')
  assert.equal(band(75, 6), false, 'under the rear arch')
  assert.equal(band(5, 6), false, 'the nose')
  assert.equal(band(95, 6), false, 'the tail')
  assert.equal(sillBand({ wells: [], size: SIZE })(50, 6), false, 'a car with no wheel wells has no sill band')
  assert.equal(sillBand({ wells: null, size: SIZE })(50, 6), false)
})

test('the edge rule changes the sill, and only the sill (#584: the rim round the steiner intake)', () => {
  const chart = sideChart()
  const inBand = sillBand({ wells: WELLS, size: SIZE })
  const result = edgeRuleTrespass(chart, (i) => inBand(...chart.position.get(i)), inBand)
  assert.ok(result.changed >= 20, `the rule must still clean the sill (${result.changed} texels changed)`)
  assert.equal(result.outside, 0, `${result.outside} texels outside the sill band changed: the rule reached an arch, the intake or the nose`)
})

test('the detector fails the every-edge rule (bc8fa798): arches, intake and nose all change', () => {
  const chart = sideChart()
  const inBand = sillBand({ wells: WELLS, size: SIZE })
  const result = edgeRuleTrespass(chart, () => true, inBand)
  assert.ok(result.outside >= 100, `the every-edge rule must read as trespass (${result.outside} outside of ${result.changed} changed)`)
})

test('coarse faces alone change nothing: the edge rule is opt-in per edge', () => {
  const { side, chart, pixels, lum, trimLabel, coarseTrim } = sideChart()
  assert.deepEqual(maskTrim({ side, chart, pixels, lum, trimLabel, coarseTrim }), maskTrim({ side, chart, pixels, lum, trimLabel }))
})
