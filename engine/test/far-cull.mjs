// The far city's faces, tested one by one on the GPU before they are drawn (page/far-cull.ts, #2590), and the front page's
// photo view, which has them begin a hundred metres off, kept to the front page (`looksFromWedge`).
//
// Without a GPU: the pages hand out runs that never overlap and take them back, a frame's lists are laid out so that every
// asked face is in one job of its own page, and a wide window or a raised gun on Clay St is no photo view.
//
//   node test/far-cull.mjs                        the above
//   node test/far-cull.mjs --gpu --dist DIR       and in a built SF realm (sf/build.mjs): the far city drawn whole and tested,
//                                                 in the same frame, to the same pixels: over an open sky, and behind walls
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { arg, has } from './kit.mjs'
import { CHUNK, FACE, FacePages, GROWN, PAGE_FACES, Runs, layOut } from '../page/far-cull.ts'
import { FAR_WGSL, farWhole, looksFromWedge } from '../page/far.ts'
import { shownWgsl } from '../page/far-cull.ts'
import { cappedVerticalFovDeg } from '../page/fov.ts'

// ── The photo view ──
{
  const wedge = { at: [516467, 664023] }, clay = [519928, 668927]
  const lens = (fov, aspect) => Math.tan((cappedVerticalFovDeg(fov, aspect) * Math.PI) / 360)
  const photo = Math.tan((25 * Math.PI) / 360)
  assert.ok(looksFromWedge(wedge, 516466.6, 664022.6, photo), "the front page is its own view")
  assert.ok(looksFromWedge(wedge, 516467 + 7010, 664023, photo, true), 'and stays so as it flies 701 m to a sign, over cells that stay behind')
  for (const [w, h] of [[1920, 1080], [3384, 1233], [3440, 1440], [5120, 1440]]) for (const zoom of [1, 1.2, 1.5, 2.2]) {
    assert.ok(!looksFromWedge(wedge, ...clay, lens(58, w / h) / zoom), `${w} x ${h}, ${zoom} times zoomed, on Clay St: the city is cells to its usual reach`)
  }
  console.log('  ok   the photo view stays on the front page, for wide windows and raised guns too')
}
// ── Faces grown to a pixel ──
// A landmark's faces are under a pixel from far, and the vertex shader grows them: a test that asks about one as it was laid
// leaves it out, and the sky shows through the tower. (A coated tower lost its so: 100 pixels of one, from Clay St.)
{
  for (const layer of ['hero', 'hero-coated']) assert.ok(GROWN.includes(farWhole(layer)), `the faces of ${layer} are grown to a pixel`)
  const uses = (text) => text.match(/grownToPixel\((?:b\.whole|whole|wgWhole)\)/g) ?? []
  assert.equal(uses(FAR_WGSL).length, 1, 'the vertex shader grows those')
  assert.deepEqual(uses(readFileSync(new URL('../page/far-cull.ts', import.meta.url), 'utf8')), ['grownToPixel(whole)', 'grownToPixel(wgWhole)'], 'and neither a section nor a face of those is left out for being small')
  console.log("  ok   no landmark's face, plain or coated, is left out for being under a pixel")
}
// ── Runs of a page ──
{
  const runs = new Runs(1000), held = new Map()
  let seed = 7
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
  for (let i = 0; i < 4000; i++) {
    if (held.size && rnd() < 0.48) { const [at, n] = [...held][Math.floor(rnd() * held.size)]; held.delete(at); runs.give(at, n) }
    else { const n = 1 + Math.floor(rnd() * 120), at = runs.take(n); if (at >= 0) { for (const [a, m] of held) assert.ok(at + n <= a || a + m <= at, 'two runs overlap'); assert.ok(at + n <= 1000); held.set(at, n) } }
  }
  for (const [at, n] of held) runs.give(at, n)
  assert.equal(runs.take(1000), 0, 'all given back, the page is whole again')
  console.log('  ok   a page hands out and takes back its runs')
}
globalThis.GPUBufferUsage ??= { VERTEX: 32, STORAGE: 128, COPY_DST: 8 }
{
  const made = []
  const pages = new FacePages({ createBuffer: (d) => { const b = { ...d, destroy() { this.gone = true } }; made.push(b); return b } })
  const a = pages.take(100 * FACE), b = pages.take(50 * FACE)
  assert.ok(a.buffer === b.buffer && b.first === 100 && made[0].size === PAGE_FACES * FACE)
  a.give(); a.give()
  assert.equal(pages.take(100 * FACE).first, 0, 'given back twice is given back once')
  assert.equal(pages.take(100 * FACE).first, 150)
  assert.equal(pages.take(PAGE_FACES * FACE).buffer, made[1], 'a second page when the first is full')
  pages.destroy()
  assert.ok(made.every((m) => m.gone))
  // ── A frame's lists ──
  const words = new Uint32Array(4 * 64), of = (b) => made.indexOf(b)
  const list = (rows) => ({ n: rows.length, bufs: rows.map((r) => made[r[0]]), slot: Int32Array.from(rows, (r) => r[1]), start: Int32Array.from(rows, (r) => r[2]), count: Int32Array.from(rows, (r) => r[3]) })
  const rows = [[0, 1, 0, 300], [1, 2, 10, 256], [0, 3, 700, 1]]
  const out = layOut([{ name: 'opaque', list: list(rows) }, { name: 'draw', list: list(rows.slice(0, 1)) }], of, 2, words)
  assert.deepEqual(out.jobs.map((j) => [j.list, j.page, j.draws, j.chunks, j.base]), [['opaque', 0, 2, 3, 0], ['opaque', 1, 1, 1, 301], ['draw', 0, 1, 2, 557]])
  assert.equal(out.faces, 857); assert.equal(out.chunks, 6)
  assert.deepEqual([...words.slice(0, 8)], [0, 300, 1, 0, 700, 1, 3, Math.ceil(300 / CHUNK)])
  assert.equal(layOut([{ name: 'draw', list: { ...list(rows), bufs: [made[0], {}, made[0]] } }], of, 2, words), null, 'a band outside the pages is no frame for it')
  assert.equal(layOut([{ name: 'draw', list: list(rows) }], of, 2, new Uint32Array(8)), null, 'nor are more draws than it has room for')
  console.log("  ok   a frame's lists are laid out by page")
}
// (Throws when far.ts no longer has the pieces it swaps.)
assert.ok(shownWgsl(FAR_WGSL).includes('fn vsNeonShown'))

if (has('gpu')) {
  const { start } = await import('./kit.mjs')
  const { plain } = await import('../player/serve.mjs')
  const dist = arg('dist', null)
  assert.ok(dist && existsSync(join(dist, 'sf', 'index.html')), '--gpu needs --dist, a built SF realm')
  const { page: open, check, finish } = await start()
  const site = await plain(resolve(dist), '127.0.0.1', 0)
  const page = await open({ size: [1692, 645], dpr: 1 })
  await page.addInitScript(watchFar)
  await page.goto(`${site.url}/sf/index.html?start=clay&quality=med&sound=0`)
  await page.waitForFunction(() => globalThis.engine?.homecoming?.landed && engine.far.whole && engine.far.stats.cull === 'on', null, { timeout: 170_000 })
  for (let i = 0; i < 4; i++) {
    await page.evaluate((i) => { engine.pose.yaw += i ? Math.PI / 2 : 0 }, i)
    await page.waitForTimeout(1500)
    // (Walls: left, right, top and bottom as shares of the picture, and how far off, in cells.)
    for (const [name, walls] of [['an open sky', []], ['walls before it', [[0, 0.3, 0.42, 1, 200], [0.5, 0.2, 0.55, 1, 3000], [0.6, 0.45, 1, 1, 9000]]]]) {
      const r = await page.evaluate((w) => __bothWays(w), walls)
      // One pixel in a million may fall to the other side of the margin a wall is given.
      check(r.how.join() === 'off,on' && r.drawn > 1000 && r.off <= Math.ceil(r.drawn / 1e6), `turn ${i}, ${name}: ${r.drawn} pixels of far city, ${r.off} not the same (${r.how})`)
    }
  }
  // The city let go, as for the Studio, with uploads under way, and come back to: the pages are made anew and the picture is the same.
  const faults = await page.evaluate(async () => {
    const said = []
    __device().addEventListener('uncapturederror', (e) => said.push(e.error.message.slice(0, 200)))
    engine.far.releaseHeld()
    await new Promise((r) => setTimeout(r, 300))
    engine.far.releaseHeld()
    return said
  })
  await page.waitForTimeout(1000)
  await page.waitForFunction(() => engine.far.whole && engine.far.stats.cull === 'on' && engine.far.stats.faces > 1000 && !engine.far.stats.coming, null, { timeout: 60_000 })
  const back = await page.evaluate(() => __bothWays([]))
  check(!faults.length && back.how.join() === 'off,on' && back.drawn > 1000 && back.off <= Math.ceil(back.drawn / 1e6), `let go and come back to: ${back.drawn} pixels of far city, ${back.off} not the same ${faults.join('; ')}`)
  await site.close?.()
  await finish('far-cull')
} else console.log('far-cull: ok')

/** In the page: `__bothWays(walls)` draws the next frame's far city twice over, into textures of its own, and compares them. */
function watchFar() {
  const ask = GPUAdapter.prototype.requestDevice, look = GPUTexture.prototype.createView, formats = new WeakMap()
  let device = null, wall = null
  GPUAdapter.prototype.requestDevice = async function (d) { const v = await ask.call(this, d); device ??= v; return v }
  GPUTexture.prototype.createView = function (d) { const v = look.call(this, d); formats.set(v, d?.format ?? this.format); return v }
  globalThis.__device = () => device
  globalThis.__bothWays = (walls) => new Promise((done, fail) => {
    const far = engine.far, draw = far.draw
    far.draw = function (encoder, to, view, velocity, ndcJitter) {
      far.draw = draw
      try {
        const [w, h] = to.size, alloc = to.allocSize ?? to.size, format = formats.get(to.color), depthFormat = formats.get(to.depth), bytes = format === 'rgba16float' ? 8 : 4
        const row = Math.ceil((alloc[0] * bytes) / 256) * 256, e = device.createCommandEncoder(), out = [], how = []
        wall ??= device.createRenderPipeline({ layout: 'auto', primitive: { topology: 'triangle-list' }, depthStencil: { format: depthFormat, depthWriteEnabled: true, depthCompare: 'always' },
          vertex: { module: device.createShaderModule({ code: '@vertex fn v(@builtin(vertex_index) i: u32, @builtin(instance_index) k: u32) -> @builtin(position) vec4f { return vec4f(f32(i & 1u) * 4.0 - 1.0, f32(i >> 1u) * 4.0 - 1.0, 1.0 / f32(k), 1.0); }' }) } })
        for (const culls of [false, true]) {
          const U = GPUTextureUsage
          const color = device.createTexture({ size: alloc, format, usage: U.RENDER_ATTACHMENT | U.COPY_SRC }), depth = device.createTexture({ size: alloc, format: depthFormat, usage: U.RENDER_ATTACHMENT | U.TEXTURE_BINDING })
          const p = e.beginRenderPass({ colorAttachments: [{ view: color.createView(), loadOp: 'clear', storeOp: 'store' }], depthStencilAttachment: { view: depth.createView(), depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' } }); p.end()
          for (const [x0, y0, x1, y1, off] of walls) {
            const q = e.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: depth.createView(), depthLoadOp: 'load', depthStoreOp: 'store' } })
            q.setPipeline(wall); q.setScissorRect(Math.round(x0 * w), Math.round(y0 * h), Math.round((x1 - x0) * w), Math.round((y1 - y0) * h)); q.draw(3, 1, 0, off); q.end()
          }
          far.culls = culls
          draw.call(far, e, { ...to, color: color.createView(), depth: depth.createView(), allocSize: alloc }, view, null, ndcJitter)
          how.push(far.stats.cull)
          const read = device.createBuffer({ size: row * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
          e.copyTextureToBuffer({ texture: color }, { buffer: read, bytesPerRow: row }, [w, h]); out.push(read)
        }
        far.culls = true
        device.queue.submit([e.finish()])
        Promise.all(out.map((b) => b.mapAsync(GPUMapMode.READ))).then(() => {
          const [a, b] = out.map((o) => new Uint32Array(o.getMappedRange())), n = bytes / 4
          let drawn = 0, off = 0
          for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = (y * row) / 4 + x * n; let some = 0, other = 0; for (let k = 0; k < n; k++) { some |= a[o + k]; other |= a[o + k] ^ b[o + k] } if (some) drawn++; if (other) off++ }
          done({ how, drawn, off })
        }, fail)
      } catch (error) { fail(error) }
      return draw.call(far, encoder, to, view, velocity, ndcJitter)
    }
  })
}
