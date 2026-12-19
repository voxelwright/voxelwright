// Small, controlled frame differences exercise the same readers used at
// publication. A green row from a builder cannot stand in for these pixels.
import assert from 'node:assert/strict'
import { compare, inspectFrames, judgeTailClearInsert, pictures } from '../../sf/packed-review.mjs'
import { cutWindows, setWindowNormals, windowFields } from '../../sf/husk-windows.mjs'
import { HERO_PART_ID } from '../../page/hero-limits.mjs'
import { collectFrames } from '../../sf/assemble/game.mjs'
import { writePng } from '../../sf/detail.mjs'

export async function checkPackedReview() {
  const width = 960, height = 540
  const frame = (base, rects) => {
    const data = base ? base.data.slice() : new Uint8ClampedArray(width * height * 4).fill(128)
    for (const [x, y, w, h, value] of rects) {
      for (let row = y; row < y+h; ++row) data.fill(value, 4*(row*width + x), 4*(row*width + x+w))
    }
    return { width, height, data }
  }
  const still = frame(null, [[250, 220, 380, 3, 240]])
  const door = frame(still, [[420, 140, 100, 135, 50]])
  const lit = frame(still, [[280, 320, 35, 13, 239], [630, 320, 35, 13, 239]])
  const base = Object.fromEntries(pictures.map(n => [n, n.includes('open-') ? door :
    n.includes('headlights') || n.includes('brakes') ? lit : still]))
  const rows = changes => inspectFrames(n => changes[n] ?? base[n])
  assert.ok(Object.values(rows({})).every(r => r.pass))
  const hole = frame(still, [[417, 178, 6, 5, 0]])
  const bad = rows({
    'desktop-open-left.png': still, 'phone-brakes.png': frame(still, [[280, 320, 35, 13, 239]]),
    'phone-repeat.png': hole, 'desktop-right.png': hole, 'phone-left.png': frame(still, [[250, 220, 380, 3, 128]]),
  })
  for (const key of ['desktop_actions', 'phone_actions', 'phone_flicker', 'desktop_phone', 'packed_reflections']) {
    assert.equal(bad[key].pass, false, key)
  }
  assert.equal(compare(hole, still).largest, 30)
  assert.equal(compare(still, hole).largest, 30)
  assert.ok(bad.desktop_flicker.pass)
  const blown = frame(still, [[280, 320, 35, 13, 255], [630, 320, 35, 13, 255]])
  const rear = frame(still, []), spill = frame(lit, [])
  for (let y = 333; y < 339; ++y) for (let x = 280; x < 310; ++x) {
    const i = 4*(y*width+x)
    rear.data.set([20, 70, 136], i)
    spill.data.set([241, 72, 139], i)
  }
  const lostDetail = rows({ 'desktop-headlights.png': blown, 'phone-rear.png': rear, 'phone-brakes.png': spill })
  assert.match(lostDetail.desktop_actions.why, /lens detail/)
  assert.match(lostDetail.phone_actions.why, /spills/)
  assert.equal(lostDetail.phone_actions.measures.brakes.largest, 180)
  assert.throws(() => rows({ 'desktop-front.png': { width: 640, height: 360 } }), /16:9/)
  // Clear reverse insert brake-spill check: fails when a red+clear housing lights up its neutral reverse insert,
  // passes when the clear insert stays unlit, and never penalizes an all-clear housing with no red brake area.
  {
    const cls = new Uint8Array(width * height)
    const offImg = frame(still, []), onBad = frame(still, []), onGood = frame(still, [])
    // Left lamp: red region x 260..300 y 300..330 (1200 px), clear insert x 306..326 y 300..320 (400 px, >2 px from red)
    for (let y = 300; y < 330; y++) for (let x = 260; x < 300; x++) {
      const p = y * width + x; cls[p] = 1
      offImg.data.set([150, 40, 40, 255], p * 4)
      onBad.data.set([255, 60, 60, 255], p * 4)
      onGood.data.set([255, 60, 60, 255], p * 4)
    }
    for (let y = 300; y < 320; y++) for (let x = 306; x < 326; x++) {
      const p = y * width + x; cls[p] = 2
      offImg.data.set([155, 155, 155, 255], p * 4)
      onBad.data.set([250, 120, 120, 255], p * 4) // clear insert lit up (+95 R)
      onGood.data.set([165, 158, 158, 255], p * 4) // clear insert stays unlit (+10 R)
    }
    const failRes = judgeTailClearInsert(cls, width, height, offImg, onBad)
    assert.equal(failRes.spill, true)
    assert.equal(failRes.sides[0].spill, true)
    assert.ok(failRes.sides[0].clearGainMed > 55 && failRes.sides[0].clearLitShare > 0.45)
    const passRes = judgeTailClearInsert(cls, width, height, offImg, onGood)
    assert.equal(passRes.spill, false)
    assert.equal(passRes.sides[0].spill, false)
    // All-clear housing (zero red brake pixels): lighting up clear pixels must NOT trigger a blanket penalty.
    const allClearCls = new Uint8Array(width * height)
    for (let y = 300; y < 320; y++) for (let x = 306; x < 326; x++) allClearCls[y * width + x] = 2
    const clearOnlyRes = judgeTailClearInsert(allClearCls, width, height, offImg, onBad)
    assert.equal(clearOnlyRes.spill, false)
    assert.equal(clearOnlyRes.sides[0].redPx, 0)
  }
  console.log('  ok   packed frames catch a stuck door, a single lamp, flicker, holes in either tier, reverse-insert brake spill and missing highlights')

  // Two triangles share a diagonal. Cutting a window across both must create
  // one crossing there, preserve area/winding and keep every piece on its door.
  const vertex = [[0,0],[1,0],[1,1],[0,1]].map(([u,v]) => [u,v,0,0,0,1,u,v,0])
  const indices = [0,1,2,0,2,3]
  const mask = { width: 2, height: 2, data: Uint8Array.from([0,0,0,0,255,0,0,0,0,0,0,0,255,0,0,0]) }
  const body = HERO_PART_ID.BODY
  const { index, panes, anim } = cutWindows(mask, vertex.flat(), indices, [body,body], [0,0], [1,1],
    (a,b,t) => vertex.push(vertex[a].map((x,j) => x + t*(vertex[b][j]-x))) - 1)
  assert.equal(vertex.length, 7)
  assert.equal(index.length, 18)
  assert.deepEqual(anim, [1,1,1,1,1,1])
  let total = 0, glass = 0
  for (let i = 0; i < index.length; i += 3) {
    const [[x,y],[u,v],[s,t]] = [...index.subarray(i,i+3)].map(k => vertex[k])
    const twice = (u-x)*(t-y) - (v-y)*(s-x)
    assert.ok(twice > 0)
    total += twice
    if (panes[i/3] >= 0) glass += twice
  }
  assert.ok(Math.abs(total - 2) < 1e-5 && Math.abs(glass - 1) < .01)
  const normal = [.1, 0, Math.sqrt(.99)]
  const fields = windowFields([{ normal, direction: [0,0,1], origin: [0,0,0], slope: new Array(9).fill(0) }],
    { sx: 1, point: (...a) => a, mmPerUnit: 1 })
  const flat = Float32Array.from(vertex.flat()), copies = []
  setWindowNormals(flat,index,panes,fields,(i,n) => 6 + copies.push(n))
  assert.equal(copies.length, 3)
  for (let i=0; i<index.length; ++i) {
    const v = index[i]
    const nx = v < 7 ? flat[v*9+3] : copies[v-7][0]
    assert.ok(Math.abs(nx - (panes[Math.floor(i/3)] >= 0 ? .1 : 0)) < 1e-6)
  }
  assert.throws(() => windowFields([{}], {}), /glass origin/)
  // The same pane, simplified to a roof edge with a normal on the metal
  // side of the crease. It must reflect like the rest of the pane.
  const roof = new Float32Array(vertex.slice(0,3).flat())
  roof.set([-.5, 0, Math.sqrt(.75)], 3)
  setWindowNormals(roof, [0,1,2], [0], fields, () => assert.fail('no shared paint vertex'))
  assert.ok(Math.abs(roof[3]-.1) < 1e-6)
  console.log('  ok   masked pane clipping preserves shared edges and hinge ids, fitted normals leave the adjacent paint alone')

  const origin = 'http://127.0.0.1:19755', saved = []
  const sink = await collectFrames(origin, (n,b) => saved.push([n,b]))
  try {
    const body = writePng(1,1,new Uint8Array([10,20,30,255]))
    const name = pictures[0]
    const post = (path, source = origin, data = body) =>
      fetch(sink.url + path, { method:'POST', headers:{origin:source}, body:data }).then(r=>r.status)
    assert.equal(await post('junk.png'), 403)
    assert.equal(await post(name, 'https://elsewhere.invalid'), 403)
    assert.equal(await post(name, origin, 'garbage'), 400)
    assert.equal(await post(name), 204)
    assert.equal(await post(name), 403)
    assert.deepEqual(saved, [[name,Buffer.from(body)]])
  } finally { sink.stop() }
  console.log('  ok   private capture accepts one PNG per pose from its own loopback workbench')
}
