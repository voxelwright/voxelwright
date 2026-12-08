// The lamp mirror check (#584, m21): sf/lamp-mirror.mjs on synthetic masks, on the committed masks of every car, and on the
// masks the pious and the furia had before the cut learned to apply a side trace to both sides (fixtures: the old front,
// rear and top of each, which the check must refuse). Also hero-mask-draft's `tracedViews`. No GPU, no wasm.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { MASK_ID } from '../sf/asset-masks.mjs'
import { tracedViews } from '../sf/hero-mask-draft.mjs'
import { MIN_LAMP_MIRROR, lampMirror, lampMirrorFault, lampMirrorLimit, lampSides, readMasksDir } from '../sf/lamp-mirror.mjs'

let passed = 0
const test = (name, fn) => { fn(); passed++; console.log(`ok - ${name}`) }

const W = 100, H = 60
/** A blank mask with `box`es `[x0, y0, x1, y1]` of LAMP. */
function mask(boxes) {
  const m = new Uint8Array(W * H).fill(MASK_ID.PAINT)
  for (const [x0, y0, x1, y1] of boxes) for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) m[y * W + x] = MASK_ID.LAMP
  return { W, H, mask: m }
}
const views = (front, rear = front, top = mask([])) => ({ front, rear, top })

test('a mirrored pair reads 1 and passes', () => {
  const pair = mask([[10, 20, 30, 30], [70, 20, 90, 30]])
  assert.equal(lampSides(pair, 'front').ratio, 1)
  assert.equal(lampMirrorFault(views(pair)), null)
})

test('a pair whose one side is smaller reads the smaller over the larger', () => {
  const lop = mask([[10, 20, 30, 30], [70, 20, 80, 30]])
  const s = lampSides(lop, 'front')
  assert.deepEqual([s.a, s.b, s.ratio], [200, 100, 0.5])
  assert.match(lampMirrorFault(views(lop), null, 'x'), /^x: .*front 200 against 100 lamp pixels \(0\.50, least 0\.85\)/)
})

test('the top view halves by rows, not columns', () => {
  const top = mask([[40, 5, 60, 15], [40, 45, 60, 50]])
  const s = lampSides(top, 'top')
  assert.deepEqual([s.a, s.b], [200, 100])
  assert.match(lampMirrorFault({ top }), /top 200 against 100/)
})

test('a view with almost no lamp is not read; one with none reads 1', () => {
  const dot = mask([[10, 20, 12, 22]])
  assert.equal(lampMirror(views(dot)).front.read, false)
  assert.equal(lampMirrorFault(views(dot)), null)
  assert.equal(lampSides(mask([]), 'front').ratio, 1)
})

test('a reviewed allowance lowers one view\'s limit and needs a reason', () => {
  const lop = mask([[10, 20, 30, 30], [70, 20, 80, 30]])
  assert.equal(lampMirrorFault(views(lop), { front: { min: 0.4, why: 'asymmetric reference' }, rear: { min: 0.4, why: 'asymmetric reference' } }), null)
  assert.match(lampMirrorFault(views(lop), { front: { min: 0.4, why: 'x' } }), /rear/, 'the allowance covers its own view only')
  assert.throws(() => lampMirrorLimit({ front: { min: 0.4 } }, 'front'), /needs a min between 0 and 1 and a why/)
  assert.throws(() => lampMirrorLimit({ front: { min: 0.4, why: '  ' } }, 'front'), /needs a min/)
  assert.equal(lampMirrorLimit(null, 'front'), MIN_LAMP_MIRROR)
})

test('a trace on one side view is applied to the other', () => {
  assert.deepEqual(tracedViews(['left']).sort(), ['left', 'right'])
  assert.deepEqual(tracedViews(['right']).sort(), ['left', 'right'])
  assert.deepEqual(tracedViews(['front', 'top']), ['front', 'top'])
  assert.deepEqual(tracedViews(['left', 'top']).sort(), ['left', 'right', 'top'])
})

const fixture = (name) => readMasksDir(new URL(`./fixtures/lamp-mirror/${name}/`, import.meta.url).pathname)

test('the pious\'s old masks (right headlamp bloomed twice its left) are refused', () => {
  const fault = lampMirrorFault(fixture('pious-old'), null, 'pious')
  assert.match(fault, /front 555 against 416/)
  assert.match(fault, /top 1251 against 1025/)
})

test('the furia\'s old masks (left tail lamp a smaller pair of rings) are refused', () => {
  assert.match(lampMirrorFault(fixture('furia-old'), null, 'furia'), /rear 790 against 1065/)
})

test('every car\'s committed masks pass, with their reviewed allowances', () => {
  const root = new URL('../sf/masks/', import.meta.url)
  const ids = readdirSync(root).filter((n) => existsSync(new URL(`${n}/mask.json`, root)))
  assert.ok(ids.length >= 8, `${ids.length} cars have masks`)
  for (const id of ids) {
    const manifest = JSON.parse(readFileSync(new URL(`${id}/mask.json`, root), 'utf8'))
    const fault = lampMirrorFault(readMasksDir(new URL(`${id}/`, root).pathname), manifest.lampMirror, id)
    assert.equal(fault, null, fault ?? '')
  }
})

console.log(`lamp-mirror: ${passed} passed`)
