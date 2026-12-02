// The PLAY sign's painter and record, checked without a GPU (#429, page/neon.ts, sf/boards.json): what its text says
// (the arrow's word and the blade's), the chase (the Castro Theatre's: edges, the words red twice, letter by letter from
// the top, held), its layout (the blade's point where its record stands it, the parts of its picture that are sign),
// and that sf/boards.mjs lays the file with the way in as a neon sign and refuses one that is wrong.
//
//   node test/neon.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { bladeAt, bladeCap, bladeLightSpan, bladeOf, bladeParts, bladeWide, chase, neonEmitter, ROUND } from '../page/neon.ts'
import { seated, wrong } from '../sf/boards.mjs'
import { here } from './kit.mjs'

const failures = []
const check = (name, fn) => { try { fn(); console.log(`  ok   ${name}`) } catch (e) { failures.push(name); console.log(`  FAIL ${name}: ${e.message.split('\n')[0]}`) } }

console.log('neon sign')
check('two lines: the arrow\'s word, then the blade\'s', () => {
  assert.deepEqual(bladeOf('PLAY\nFREE ROAM'), { arrow: 'PLAY', word: 'FREE ROAM' })
  assert.deepEqual(bladeOf('play\n  free   roam '), { arrow: 'PLAY', word: 'FREE ROAM' })
})
check('one line is the blade\'s alone; what it has no skeleton for is a space', () => {
  assert.deepEqual(bladeOf('CASTRO'), { arrow: '', word: 'CASTRO' })
  assert.deepEqual(bladeOf('A#B'), { arrow: '', word: 'A B' })
})
check('the chase: edges alone, the words red twice, letter by letter from the top, held, out', () => {
  const b = bladeOf('PLAY\nFREE ROAM'), at = (t) => chase(t, b).fill.join('')
  assert.equal(chase(0, b).fill.length, 8)
  assert.equal(at(0.5), '00000000')
  assert.equal(at(1.3), '11111111')
  assert.equal(at(1.6), '00000000')
  assert.equal(at(2.9), '10000000')
  assert.equal(at(2.8 + 0.32 * 3 + 0.01), '11110000')
  assert.equal(at(ROUND - 1), '11111111')
  assert.equal(at(ROUND - 0.4), '00000000')
  assert.equal(at(ROUND + 0.5), at(0.5))
})
check('the arrow\'s word lights a letter at a time; the bulbs run; hovered, all of it burns', () => {
  const b = bladeOf('PLAY\nFREE ROAM')
  assert.equal(chase(0.4, b).arrow.join(''), '1100')
  assert.equal(chase(1.6, b).arrow.join(''), '1111')
  assert.notEqual(chase(0, b).bulbs, chase(0.2, b).bulbs)
  assert.equal(chase(0.5, b, 1).fill.join('') + chase(0.5, b, 1).arrow.join(''), '111111111111')
  assert.equal(chase(0.5, b, 0, true).fill.join('') + chase(7, b, 0, true).bulbs, '111111110')
})
check('its layout: the blade\'s point inside the picture, the arrow to its left, its letters a share of it', () => {
  const b = bladeOf('PLAY\nFREE ROAM'), at = bladeAt(b)
  assert.ok(bladeWide(b) > 0.25 && bladeWide(b) < 0.45, `as wide as ${bladeWide(b)} of its height`)
  assert.ok(at > 0.6 && at < 0.9, `the blade ${at} across`)
  // (Its brackets reach out from the blade's back edge to the wall, on the right: a sign without an arrow has its blade left of its picture's middle.)
  assert.ok(bladeAt(bladeOf('CASTRO')) < 0.5 && bladeAt(bladeOf('CASTRO')) > 0.3)
  assert.ok(bladeCap(b) > 0.05 && bladeCap(b) < 0.1)
})
check('the parts of its picture that are sign: the blade under the arrow, and nothing of the clear corner beside the blade', () => {
  const b = bladeOf('PLAY\nFREE ROAM'), [blade, arrow] = bladeParts(b), at = bladeAt(b)
  assert.ok(blade[0] < at && blade[2] > at && blade[1] === 0, 'the blade is round its point')
  assert.ok(arrow[1] >= blade[3] - 0.05 && arrow[3] === 1 && arrow[0] === 0, 'the arrow is over it')
  // (The clear corner under the arrow and left of the blade, where a logo may be seen: on neither part.)
  const corner = [0.1, 0.3], on = (p) => corner[0] >= p[0] && corner[0] <= p[2] && corner[1] >= p[1] && corner[1] <= p[3]
  assert.ok(!on(blade) && !on(arrow))
  assert.equal(bladeParts(bladeOf('CASTRO')).length, 1)
})
check('wall-wash emitter: off by day, vertical blade line at night, red mask follows chase', () => {
  const b = bladeOf('PLAY\nFREE ROAM')
  const sp = bladeLightSpan(b)
  assert.ok(sp.y0 > 0.04 && sp.y0 < 0.15 && sp.y1 > 0.65 && sp.y1 < 0.85, `span ${sp.y0}..${sp.y1}`)
  assert.ok(sp.arrow && sp.arrow[0] < 0 && sp.arrow[1] > sp.y1 && sp.arrow[1] < 1, `arrow ${sp.arrow}`)
  assert.equal(bladeLightSpan(bladeOf('CASTRO')).arrow, null)
  const sh = { middle: [525200, 2080, 670600], right: [-Math.SQRT1_2, 0, Math.SQRT1_2], wide: 600, high: 1800 }
  // Daytime / dark returns null (no GPU work).
  assert.equal(neonEmitter(sh, b, { fill: Array(8).fill(1), arrow: Array(4).fill(1), night: 0, hot: 0 }), null)
  // Edges alone: cyan on, red mask 0.
  const cyanOnly = neonEmitter(sh, b, { fill: Array(8).fill(0), arrow: [1, 1, 0, 0], night: 1, hot: 0 })
  assert.ok(cyanOnly && cyanOnly.mask === 0 && cyanOnly.letters === 8)
  assert.ok(cyanOnly.cyan[2] > cyanOnly.cyan[0] * 5 && cyanOnly.red[0] > cyanOnly.red[1] * 5)
  assert.ok(cyanOnly.span > 1000 && cyanOnly.range > 800 && cyanOnly.topPower > 0)
  // Top two letters chasing red: bits 0 and 1 set.
  const chasing = neonEmitter(sh, b, { fill: [1, 1, 0, 0, 0, 0, 0, 0], arrow: [1, 1, 1, 1], night: 1, hot: 0 })
  assert.equal(chasing.mask, 0b11)
  assert.ok(chasing.topPower > cyanOnly.topPower)
  // Hovered: all 8 letters burning red (0xff) and boosted.
  const hovered = neonEmitter(sh, b, { fill: Array(8).fill(1), arrow: Array(4).fill(1), night: 1, hot: 1 })
  assert.equal(hovered.mask, 0xff)
  assert.ok(hovered.cyan[2] > cyanOnly.cyan[2] && hovered.red[0] > cyanOnly.red[0])
})

console.log('\nthe file')
const raw = JSON.parse(readFileSync(join(here, 'sf/boards.json'), 'utf8'))
check('sf/boards.json can be laid, the way in a neon sign that says PLAY and FREE ROAM', () => {
  assert.deepEqual(wrong(raw), [])
  const way = seated(raw).boards.find((b) => b.does === 'explore')
  assert.equal(way.type, 'neon')
  assert.deepEqual(bladeOf(way.content.text), { arrow: 'PLAY', word: 'FREE ROAM' })
  assert.ok(way.size >= 150, `${way.size} m tall`)
})
check('a neon sign that is wrong is refused', () => {
  const way = raw.boards.find((b) => b.does === 'explore'), bad = (change) => wrong({ ...raw, boards: raw.boards.map((b) => (b === way ? change(structuredClone(b)) : b)) })
  assert.ok(bad((b) => { b.roofs[b.on].size = 400; return b }).length)
  assert.ok(bad((b) => { b.content = { text: '' }; return b }).length)
  assert.ok(bad((b) => { b.roofs[b.on].upright = { size: 'tall' }; return b }).length)
  assert.ok(bad((b) => { b.roofs[b.on].upright = { wide: 3 }; return b }).length)
  assert.ok(wrong({ ...raw, boards: raw.boards.map((b) => (b.type === 'logo' ? { ...b, upright: { size: 9 } } : b)) }).length, 'only a neon sign stands otherwise upright')
})

console.log(failures.length ? `\nneon: ${failures.length} failed` : '\nneon: passed')
process.exit(failures.length ? 1 : 0)
