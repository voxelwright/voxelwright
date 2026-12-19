// Small, controlled frame differences exercise the same readers used at
// publication. A green row from a builder cannot stand in for these pixels.
import assert from 'node:assert/strict'
import { applyTailClearInsert, checkTailClearInsert, compare, inspectFrames, judgeTailClearInsert, pictures, projectRearTailClasses } from '../../sf/packed-review.mjs'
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
  // passes when the clear insert stays unlit, isolates disconnected housings on the same side, preserves warm
  // yellow turn signals, uses perspective-correct projection, and preserves existing failure messages.
  {
    const cls = new Uint8Array(width * height)
    const offImg = frame(still, []), onBad = frame(still, []), onGood = frame(still, [])
    // Left housing A: red x 260..300 y 300..330 (1200 px), clear x 300..325 y 300..320 (connected to red; eroded core > 100 px)
    for (let y = 300; y < 330; y++) for (let x = 260; x < 300; x++) {
      const p = y * width + x; cls[p] = 1
      offImg.data.set([150, 40, 40, 255], p * 4)
      onBad.data.set([255, 60, 60, 255], p * 4)
      onGood.data.set([255, 60, 60, 255], p * 4)
    }
    for (let y = 300; y < 320; y++) for (let x = 300; x < 325; x++) {
      const p = y * width + x; cls[p] = 2
      offImg.data.set([155, 155, 155, 255], p * 4)
      onBad.data.set([250, 120, 120, 255], p * 4)
      onGood.data.set([165, 158, 158, 255], p * 4)
    }
    const failRes = judgeTailClearInsert(cls, width, height, offImg, onBad)
    assert.equal(failRes.spill, true)
    assert.equal(failRes.housings[0].spill, true)
    assert.ok(failRes.housings[0].clearGainMed > 55 && failRes.housings[0].clearLitShare > 0.45)
    const passRes = judgeTailClearInsert(cls, width, height, offImg, onGood)
    assert.equal(passRes.spill, false)
    assert.equal(passRes.housings[0].spill, false)
    // Housing isolation: an all-red housing (x 260..300) AND a disconnected all-clear housing (x 330..360)
    // on the SAME side; lighting up the all-clear housing must NOT be flagged via pooling with the red one.
    const isoCls = new Uint8Array(width * height)
    const isoOn = frame(offImg, [])
    for (let y = 300; y < 330; y++) for (let x = 260; x < 300; x++) { isoCls[y * width + x] = 1; isoOn.data.set([255, 60, 60, 255], (y * width + x) * 4) }
    for (let y = 300; y < 320; y++) for (let x = 330; x < 360; x++) { isoCls[y * width + x] = 2; isoOn.data.set([250, 120, 120, 255], (y * width + x) * 4) }
    const isoRes = judgeTailClearInsert(isoCls, width, height, offImg, isoOn)
    assert.equal(isoRes.spill, false)
    assert.equal(isoRes.housings.length, 2)
    // Projection test: perspective-correct tilted quad + warm yellow [220,200,110] NOT classified as clear!
    // Build a 4x1 colour texture: u in [0..0.25) red, [0.25..0.5) clear, [0.5..0.75) warm yellow [220,200,110], [0.75..1] clear.
    const texCol = writePng(4, 1, new Uint8Array([180, 40, 40, 255, 160, 160, 160, 255, 220, 200, 110, 255, 160, 160, 160, 255]))
    const texMask = writePng(4, 1, new Uint8Array([0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255]))
    // Tilted quad strongly angled in X (near edge at x=-200 fine cells, far edge at x=+200 fine cells -> 2.7x depth ratio)
    // spanning u=0 (red) to u=0.5 (clear) at the screen-space center: affine gives u=0.25, perspective gives u<0.25 (red)!
    const verts = new Float32Array([
      -200, 0, -40, 0, 0, 1, 0.0, 0.5, 0,
      -200, 60, -40, 0, 0, 1, 0.0, 0.5, 0,
       200, 60,  40, 0, 0, 1, 0.5, 0.5, 0,
       200, 0,  40, 0, 0, 1, 0.5, 0.5, 0,
      // Second flat quad on the right showing warm yellow [220,200,110] (u=0.62) -> must classify as 3, not 2!
      -80, 10, 50, 0, 0, 1, 0.62, 0.5, 0,
      -80, 40, 50, 0, 0, 1, 0.62, 0.5, 0,
      -80, 40, 80, 0, 0, 1, 0.62, 0.5, 0,
      -80, 10, 80, 0, 0, 1, 0.62, 0.5, 0,
    ])
    const synPack = {
      header: { lengthMm: 4600 },
      parts: [{ name: 'outside', vertexCount: 8, vertex: verts, index: new Uint32Array([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]), colourBytes: texCol, maskBytes: texMask }],
    }
    const pCls = projectRearTailClasses(synPack, [46, 14, 18], 320, 180)
    // On the strongly tilted quad (left/center), perspective shifts midpoint UV toward the near red edge (more red than clear).
    let nRed = 0, nClr = 0, nOther = 0
    for (let i = 0; i < pCls.length; i++) { if (pCls[i] === 1) nRed++; else if (pCls[i] === 2) nClr++; else if (pCls[i] === 3) nOther++ }
    assert.ok(nRed > nClr * 1.3, `perspective-correct interpolation must weight near red half larger than far clear half: red=${nRed}, clr=${nClr}`)
    assert.ok(nOther > 50, `warm yellow [220,200,110] must classify as other (3), not clear (2): other=${nOther}`)
    // End-to-end checkTailClearInsert + applyTailClearInsert preserves existing failure messages!
    const existingRow = { pass: false, why: 'open-left', measures: { brakes: {} } }
    applyTailClearInsert(existingRow, failRes)
    assert.equal(existingRow.pass, false)
    assert.equal(existingRow.why, 'open-left, brake light spills into clear reverse insert')
    assert.ok(checkTailClearInsert(synPack, [46, 14, 18], { width: 320, height: 180, data: new Uint8ClampedArray(320 * 180 * 4) }, { width: 320, height: 180, data: new Uint8ClampedArray(320 * 180 * 4) }) !== null)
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
