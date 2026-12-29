// What San Francisco says is placed in it (places/sf/placed-things.mjs, #2580): all of its records, each by the page's
// own rule, against made-up ground. The check itself is in engine/test/placed-things.mjs.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { things as listed } from '../../../engine/page/eggs-things.ts'
import { PLACED } from '../places/sf/ad-boards/placed.ts'
import { HELIPADS } from '../places/sf/flight/pads.ts'
import { billboard, placedThings } from '../places/sf/placed-things.mjs'

/** Ground whose highest solid cell is right under `y`. */
const flat = y => ({ roof_at: () => y, world_solid: (x, at) => Number(at < y), world_under: () => y, world_kind: (x, at) => at < y ? 7 : 0 })

/** What one look at a thing has lost since another, in words, or null. */
function harmed(before, after) {
  if (before.held.some((was, i) => was && !after.held[i])) return 'loses what it stands on'
  return before.clear.some((was, i) => was && !after.clear[i]) ? 'is inside the new building' : null
}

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

test('a lettering board is asked as each screen lays it, a phone\'s own sign too', async () => {
  const signs = (await placedThings()).filter(({ id }) => id.startsWith('board blog ')), roof = 529
  // The roof, less the columns `gone`, and whatever else is built.
  const core = (gone = () => false, built = () => false) => ({ world_solid: (x, y, z) => Number(y < roof ? !gone(z) : built(y, z)) })
  const stood = signs.map(t => t.look(core())), says = c => signs.map((t, i) => harmed(stood[i], t.look(c)))
  assert.ok(stood.every(({ held, clear }) => held.every(Boolean) && clear.every(Boolean)))
  // How far along the roof each reaches, and its top: the lowest height from which all may be filled.
  const top = i => { let y = roof + 200; while (!says(core(undefined, at => at >= y - 1))[i]) y--; return y }
  assert.deepEqual(signs.map(({ id, box }, i) => [id, box[1], box[3], top(i)]), [
    ['board blog (display, desktop)', 664836, 665019, 610],
    ['board blog (compact, desktop)', 664850, 665005, 612],
    ['board blog (compact, phone)', 664824, 665031, 630], // 208 wide with the gap after its last panel, 72 high from 558
  ])
  // A building into the end of the phone's sign alone.
  const [display, compact, phone] = says(core(undefined, (y, z) => y < 700 && z < 664836))
  assert.deepEqual([display, compact], [null, null]); assert.match(phone, /is inside the new building/)
  // The roof gone from under a post that only the phone's sign has.
  const lost = Array.from({ length: 207 }, (_, i) => 664824 + i).map(z => says(core(at => at === z))).filter(([a, b, c]) => !a && !b && c)
  assert.ok(lost.length > 0); for (const [, , why] of lost) assert.match(why, /loses what it stands on/)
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
