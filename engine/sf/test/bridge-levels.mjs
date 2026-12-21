import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bridgesSurvey } from '../bridges.mjs'

// The lidar's road surface (quarter cells) at span 218's twelve vertices (#2265): the top at the vertex, or the mean
// of the tops 3 m to either side where a return stood over the lane, read by hand from the sf-450-city inputs. The
// survey's own deck height rule (bridges_survey.py, read across the deck) must land on it with no fix in bridges.mjs.
const LIDAR = [543, 547, 548, 552, 556, 559, 563, 566, 568, 571, 573, 580]

test('0/208_291 span 218 rides the lidar road surface, not the truck in the scan', () => {
  const { spans } = bridgesSurvey(undefined, null)
  const deck = spans[218]
  assert.equal(deck.wid, '28326948')
  assert.equal(deck.v.length, LIDAR.length)
  for (const [i, p] of deck.v.entries()) {
    assert.ok(Math.abs(p[2] - LIDAR[i]) <= 4, `span 218 vertex ${i} at ${p[2] / 40} m, lidar road ${LIDAR[i] / 40} m`)
    if (i) assert.ok(p[2] >= deck.v[i - 1][2], `span 218 dips at vertex ${i}: the road climbs steadily here`)
  }
})
