// What is done in a worker so that no frame waits for it (#2590), with no browser: a person's textures made smaller
// (page/mip-pictures.ts), a city pack fetched and checked (page/stored-bytes.ts), and the worker that both ask
// (page/idle-worker.ts). The workers here do the real ones' work and say on which side it was done.
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { makePack } from '../sf/stream-packs.mjs'

const origin = 'https://example.test/play/'
globalThis.location = new URL(origin)
globalThis.document = { getElementById: () => null }
const { createIdleWorker } = await import('../page/idle-worker.ts')
const { makeMipPicture, mipPicture } = await import('../page/mip-pictures.ts')
const { readStoredBytes } = await import('../page/stored-bytes.ts')
const { readPackedBytes } = await import('../page/pack.ts')

const inWorker = new AsyncLocalStorage(), side = () => inWorker.getStore() ? 'worker' : 'page'
const works = {
  'mip-pictures': async (ask) => makeMipPicture(ask),
  'stored-bytes': async (ask) => ({ bytes: await readStoredBytes(ask) }),
}
const started = [], stopped = [], sent = []
let deaf = false
globalThis.Worker = class {
  constructor(url, { name }) { this.name = name; started.push(name) }
  postMessage({ id, ask }) {
    sent.push(ask)
    if (deaf) return void queueMicrotask(() => this.onerror({}))
    void inWorker.run(true, () => works[this.name](ask)).then(
      (answer) => this.onmessage({ data: { id, answer } }), (err) => this.onmessage({ data: { id, error: err.message } }))
  }
  terminate() { stopped.push(this.name) }
}

// ── The worker itself: started by the first ask, stopped when nothing was asked for a while ──
{
  works.echo = async (ask) => { if (ask === 'bad') throw new Error('cannot'); return ask }
  const echo = createIdleWorker(() => new Worker('', { name: 'echo' }), 20)
  assert.deepEqual(started, [], 'no worker before the first ask')
  assert.deepEqual(await Promise.all([echo.ask('a'), echo.ask('b')]), ['a', 'b'])
  await assert.rejects(echo.ask('bad'), /cannot/, 'what goes wrong in it is told to who asked')
  assert.deepEqual([started.length, stopped.length], [1, 0], 'one worker answers all of them')
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(stopped.length, 1, 'and it is let go when nothing is asked of it')
  assert.equal(await echo.ask('c'), 'c')
  assert.equal(started.length, 2, 'the next ask starts another')
  deaf = true
  assert.deepEqual(await Promise.all([echo.ask('d'), echo.ask('e')]), [null, null], 'one that dies leaves nobody waiting')
  deaf = false
  assert.equal(await echo.ask('f'), 'f')
}

// ── A person's textures ──
{
  const made = []
  let size = [6, 3], fails = null
  globalThis.createImageBitmap = async (from, opts) => {
    if (fails) throw new Error(fails)
    made.push(side())
    const [width, height] = opts.resizeWidth ? [opts.resizeWidth, opts.resizeHeight] : size
    return { width, height, close() {} }
  }
  const file = new ArrayBuffer(4096), ask = { bytes: new Uint8Array(file, 100, 8), mimeType: 'image/png', maxSide: Infinity }
  assert.deepEqual((await makeMipPicture(ask)).bitmaps.map((b) => `${b.width}x${b.height}`), ['6x3', '3x1', '1x1'], 'down to a single pixel')
  size = [2048, 1024]
  const capped = await makeMipPicture({ ...ask, maxSide: 512 })
  assert.deepEqual([capped.width, capped.height, capped.bitmaps.length], [512, 256, 10], 'and no longer than its cap')
  made.length = sent.length = 0
  const [a, b] = await Promise.all([mipPicture(ask), mipPicture({ ...ask, maxSide: 256 })])
  assert.deepEqual([a.bitmaps.length, b.width], [12, 256])
  assert.deepEqual([...new Set(made)], ['worker'], 'the page makes no bitmap of its own')
  assert.ok(sent.every((s) => s.bytes.buffer.byteLength === 8), 'only the picture is sent, not the file it is a part of')
  assert.equal(file.byteLength, 4096, 'which stays whole')
  fails = 'not a picture'
  await assert.rejects(mipPicture(ask), /not a picture/)
  fails = null; deaf = true; made.length = 0
  assert.equal((await mipPicture(ask)).width, 2048)
  assert.deepEqual([...new Set(made)], ['page'], 'a page whose worker will not start makes it itself')
  deaf = false
}

// ── A city pack ──
{
  const asked = [], pack = makePack([['a', Buffer.from('one')], ['b', Buffer.from('two')]])
  globalThis.fetch = async (url, init) => {
    asked.push([String(url), side(), init?.priority])
    return String(url).endsWith('town.pack') ? new Response(pack) : new Response(null, { status: 404 })
  }
  const read = async (name, member) => { const got = await readPackedBytes(name, member, 'high'); return got && Buffer.from(got).toString() }
  assert.deepEqual([await read('/packs/town.pack', 'a'), await read('/packs/town.pack', 'b')], ['one', 'two'])
  assert.deepEqual(asked, [['https://example.test/packs/town.pack', 'worker', 'high']], 'the worker fetches it, once, by its whole address')
  assert.equal(await read('/packs/no.pack', 'a'), null, 'one the host does not have is none')
  assert.ok(asked.every(([, who]) => who === 'worker'), 'and is not asked for again by the page')
  deaf = true
  assert.equal(await read('/packs/other/town.pack', 'b'), 'two', 'a page whose worker will not start fetches it itself')
  assert.equal(asked.at(-1)[1], 'page')
}
console.log('idle-worker ok')
process.exit(0)
