import test from 'node:test'
import assert from 'node:assert/strict'
import { rubbleBurstColor, sampleStruckKind } from '../page/avbd-rubble.ts'
import { palette } from '../page/palette.ts'
import { materials } from '../page/march.ts'

const colours = palette()
const stuff = materials()
const hue = (kind) => (kind >> 8 ? colours.subarray((kind >> 8) * 4, (kind >> 8) * 4 + 3) : stuff.subarray((kind & 15) * 8, (kind & 15) * 8 + 3))

test('rubbleBurstColor returns distinct non-grey linear RGB for red and blue cell kinds', () => {
  // Palette index 16 + hue * 10 + tone; tone 4 is saturated mid-bright.
  const redKind = 1 | ((16 + 0 * 10 + 4) << 8)
  const blueKind = 1 | ((16 + 16 * 10 + 4) << 8)

  const red = rubbleBurstColor(redKind, hue)
  const blue = rubbleBurstColor(blueKind, hue)

  assert.notDeepEqual(red, blue)
  assert.ok(red[0] > red[1] && red[0] > red[2], `expected red-dominant RGB, got ${red}`)
  assert.ok(blue[2] > blue[0] && blue[2] > blue[1], `expected blue-dominant RGB, got ${blue}`)
  assert.notDeepEqual(red, [0.42, 0.38, 0.34])
  assert.notDeepEqual(blue, [0.42, 0.38, 0.34])
})

test('rubbleBurstColor uses material colour when unpainted and fallback for air', () => {
  const matKind = 2 // unpainted material 2
  const matCol = rubbleBurstColor(matKind, hue)
  assert.deepEqual(matCol, [stuff[2 * 8], stuff[2 * 8 + 1], stuff[2 * 8 + 2]])

  const airCol = rubbleBurstColor(0, hue, [0.55, 0.5, 0.42])
  assert.deepEqual(airCol, [0.55, 0.5, 0.42])
})

test('sampleStruckKind finds center or adjacent solid cell before blast clears it', () => {
  const redKind = 1 | ((16 + 0 * 10 + 4) << 8)
  const blueKind = 1 | ((16 + 16 * 10 + 4) << 8)

  assert.equal(sampleStruckKind((x, y, z) => (x === 10 && y === 5 && z === 10 ? redKind : 0), [10, 5, 10], 4), redKind)
  assert.equal(sampleStruckKind((x, y, z) => (x === 10 && y === 3 && z === 10 ? blueKind : 0), [10, 5, 10], 4), blueKind)
  assert.equal(sampleStruckKind(() => 0, [10, 5, 10], 4), 0)
})
