// What San Francisco says is placed in it (places/sf/placed-things.mjs, #2580): all of its records, each by the page's
// own rule, against made-up ground. The check itself is in engine/test/placed-things.mjs.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { harmed } from '../../../engine/sf/placed-things.mjs'
import { things as listed } from '../../../engine/page/eggs-things.ts'
import { PLACED } from '../places/sf/ad-boards/placed.ts'
import { HELIPADS } from '../places/sf/flight/pads.ts'
import { billboard, placedThings } from '../places/sf/placed-things.mjs'

/** Ground whose highest solid cell is right under `y`. */
const flat = y => ({ feet_at: () => y, world_solid: (x, at) => Number(at < y), world_under: () => y, world_kind: (x, at) => at < y ? 7 : 0 })

test('the city\'s own records are all asked, each by the page\'s own rule', async () => {
  const things = await placedThings(), kinds = Map.groupBy(things, ({ id }) => id.split(' ')[0])
  assert.deepEqual([...kinds.keys()].sort(), ['billboard', 'board', 'pad', 'thing'])
  assert.equal('location' in globalThis, false, 'the address lent to the page\'s modules is taken back')
  const found = listed({ hasMedia: true }).list
  assert.deepEqual([kinds.get('thing').length, kinds.get('billboard').length, kinds.get('pad').length], [found.length, PLACED.length, Object.keys(HELIPADS).length])
  for (const [i, t] of kinds.get('thing').entries()) {
    const y = found[i].at[1], stands = by => t.look(flat(y + by)).held.every(Boolean)
    // It settles on ground up to 3 m off what was recorded, and stays where it was past that.
    assert.deepEqual([0, 29, -29, 31, -31].map(stands), [true, true, true, false, false], t.id)
    // The whole of its height is its room.
    const { clear, held } = t.look(flat(y))
    assert.ok(clear.every(Boolean) && clear.length === held.length * Math.ceil(found[i].size[1]), t.id)
  }
  for (const t of kinds.get('pad')) {
    const { y } = HELIPADS[t.id.split(' ')[1]]
    assert.deepEqual([0, 1, -1].map(by => t.look(flat(y + by)).held[0]), [true, false, false], t.id)
  }
  for (const t of [...kinds.get('billboard'), ...kinds.get('board')]) {
    const none = t.look(flat(-1000)), all = t.look(flat(10_000))
    assert.ok(none.held.length && none.clear.length && !none.held.some(Boolean) && none.clear.every(Boolean), t.id)
    assert.ok(all.held.every(Boolean) && !all.clear.some(Boolean), t.id)
  }
})

test('a billboard is asked by its own legs', () => {
  for (const [kind, base, wide] of [['roof', 330, 100], ['pole', 360, 100]]) {
    const b = billboard({ id: 'made-up', kind, ads: ['a', null], at: [300, 300], foot: 300, base, bearing: 0, wide, where: 'here' })
    const stands = b.look(flat(300)), says = y => harmed(stands, b.look(flat(y)))
    assert.ok(stands.held.every(Boolean) && stands.clear.every(Boolean), kind)
    assert.equal(says(300), null, kind)
    assert.match(says(250), /loses what it stands on/, kind)
    assert.match(says(base + 5), /is inside the new building/, kind)
  }
})
