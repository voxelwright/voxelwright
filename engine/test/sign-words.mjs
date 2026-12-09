// A sign's words are laid out and painted off the page's thread (#958). On a ROG Ally (AMD APU, Linux, Chrome) a night
// chase had a 70.7 ms frame of which `measureText` was 40.3 ms: a towed banner's words (screens.ts `show`), the
// system's font fallback paid again for each character it had not met (CJK and emoji took 42 to 45 ms the first time).
// Storefront signs (storefront-signs.ts `paintSign`) cost 7 to 8 ms a frame the same way. This runs the real sign
// worker (page/sign-words.ts) in a `worker_threads` thread with a stand-in canvas, and the page's side (screens.ts,
// storefront-signs.ts) here on a stand-in GPU device with a canvas that counts every `measureText` and `fillText`. It
// shows that:
//   (a) showing words makes no `measureText` or `fillText` call on the page's thread, before or after they come;
//   (b) the picture that comes is uploaded once, and a blank screen shows its ground until it does;
//   (c) words shown again before the first answer came show only the second (a storefront slot given to another
//       sign before its picture came shows only the new sign's);
//   (d) a worker that fails leaves the sign's ground and says so on the console;
//   (e) the worker's canvas is kept in memory (`willReadFrequently`, #942), it imports no Wasm, and the release
//       bundle builds it.
//
//   node test/sign-words.mjs
import { readFileSync } from 'node:fs'
import { Worker as NodeWorker } from 'node:worker_threads'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const finish = () => {
  if (failures.length) { console.log(`\nsign-words: ${failures.length} failed`); process.exit(1) }
  console.log('\nsign-words: all passed')
  process.exit(0)
}

// ── The page's stand-ins: a canvas that counts its text calls, and a GPU device that keeps what is uploaded ────────
const page = { measureText: 0, fillText: 0 }
const pen = () => new Proxy({
  fillStyle: '', strokeStyle: '', font: '', textAlign: '', textBaseline: '', lineWidth: 1, globalAlpha: 1,
  measureText: (t) => { page.measureText++; return { width: String(t).length * 8 } },
  fillText: () => { page.fillText++ },
  createLinearGradient: () => ({ addColorStop() {} }),
}, { get: (target, prop) => (prop in target ? target[prop] : () => {}) })
// (Set with `Object.assign`: at a module's top level `globalThis.GPUTextureUsage = {...}` is read by tsc as a declaration of
// the global for the whole project, which crashed the type check and then narrowed the real constants everywhere.)
Object.assign(globalThis, {
  OffscreenCanvas: class { constructor(w, h) { this.width = w; this.height = h } getContext() { return pen() } },
  GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 },
  GPUTextureUsage: { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 },
  GPUBufferUsage: { UNIFORM: 64, VERTEX: 32, COPY_DST: 8 },
})
const uploads = []
const device = {
  createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
  createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createRenderPipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
  createSampler: () => ({}), createTexture: () => ({ createView: () => ({}), destroy() {} }), createBuffer: () => ({ destroy() {} }),
  createBindGroup: () => ({}), createCommandEncoder: () => ({ beginRenderPass: () => ({ end() {} }), finish: () => ({}) }),
  queue: { submit() {}, writeBuffer() {}, copyExternalImageToTexture: (from, to) => uploads.push({ source: from.source, origin: to.origin }) },
}

/** A picture from the worker: what it was painted with, and whether the page let it go. */
class Bitmap { constructor(d) { Object.assign(this, d); this.closed = false } close() { this.closed = true } }
/** The real worker in a thread of its own, behind the page's `Worker` interface; its canvas is a stand-in there too. */
class ThreadWorker {
  constructor() {
    const url = new URL('../page/sign-words.ts', import.meta.url).href
    this.t = new NodeWorker(`
      const { parentPort } = require('node:worker_threads')
      const made = []
      const pen = (opts) => new Proxy({ fillStyle: '', font: '', said: [], opts,
        measureText(t) { return { width: String(t).length * 8 } }, fillText(t) { this.said.push(t) },
        createLinearGradient: () => ({ addColorStop() {} }) }, { get: (o, k) => (k in o ? o[k] : () => {}) })
      globalThis.OffscreenCanvas = class {
        constructor(w, h) { this.width = w; this.height = h; made.push(this) }
        getContext(kind, opts) { return (this.pen ??= pen(opts)) }
        transferToImageBitmap() { const b = { width: this.width, height: this.height, said: this.pen.said, opts: this.pen.opts, canvases: made.length }; this.pen.said = []; return b }
      }
      globalThis.self = { postMessage: (m) => parentPort.postMessage(m) }
      parentPort.on('message', (data) => self.onmessage({ data }))
      import(${JSON.stringify(url)}).then(() => parentPort.postMessage('ready'), (e) => parentPort.postMessage({ failed: String(e) }))
    `, { eval: true })
    this.ready = new Promise((resolve) => { this.t.once('message', (m) => { this.loaded = m; resolve() }) })
    this.t.on('message', (m) => { if (m !== 'ready' && !m.failed) this.onmessage?.({ data: 'bitmap' in m ? { ...m, bitmap: new Bitmap(m.bitmap) } : m }) })
  }
  postMessage(m) { void this.ready.then(() => this.t.postMessage(m)) }
  terminate() { void this.t.terminate() }
}
const until = async (ok, ms = 5000) => { const end = Date.now() + ms; while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 5)); return ok() }

let mods
try {
  mods = await Promise.all([import('../page/sign-paint.ts'), import('../page/screens.ts'), import('../page/storefront-signs.ts')])
} catch (e) { check(false, `page/sign-paint.ts, screens.ts and storefront-signs.ts load (${e.code ?? e.message})`); finish() }
const [{ workerPainter }, { screens }, { createStorefrontSigns }] = mods
const threads = []
const painter = workerPainter(() => { const w = new ThreadWorker(); threads.push(w); return w })
const style = { ground: '#123456', ink: '#ffffff', glows: false }

console.log('a banner\'s words (screens.ts)')
{
  const all = await screens(device, 'rgba8unorm', painter)
  const cloth = all.add({ pixels: [1024, 600], style })
  uploads.length = 0
  cloth.show({ text: '東京 🚓 café' })
  cloth.show({ text: '渋谷 🚗🔥' })
  check(page.measureText === 0 && page.fillText === 0, `showing words lays out nothing on the page's thread (${page.measureText} measureText, ${page.fillText} fillText)`)
  check(uploads.length === 1 && !(uploads[0].source instanceof Bitmap), `a blank screen shows its ground while its words come (${uploads.length} upload)`)
  check(cloth.showing.kind === 'text' && !cloth.showing.ready, 'it says its words are not ready yet')
  await until(() => cloth.showing.ready)
  await new Promise((r) => setTimeout(r, 50))
  const pictures = uploads.filter((u) => u.source instanceof Bitmap)
  check(threads.length === 1 && threads[0].loaded === 'ready', `the real worker loaded in a thread of its own (${JSON.stringify(threads[0]?.loaded)})`)
  check(pictures.length === 1, `the picture that came is uploaded once (${pictures.length})`)
  check(pictures[0]?.source.said.join('|') === '渋谷 🚗🔥', `words shown again before the first came show only the second (${JSON.stringify(pictures[0]?.source.said)})`)
  check(pictures[0]?.source.closed === true, 'the picture is let go once uploaded')
  check(pictures[0]?.source.width === 1024 && pictures[0]?.source.height === 600, 'it is painted at the screen\'s size')
  check(pictures[0]?.source.opts?.willReadFrequently === true, 'the worker\'s canvas is kept in memory (willReadFrequently: true, #942)')
  check(page.measureText === 0 && page.fillText === 0, `nor once they came (${page.measureText} measureText, ${page.fillText} fillText)`)
  // A screen given another picture, then let go, before its words came: nothing more is uploaded.
  uploads.length = 0
  cloth.show({ text: 'LATE' })
  cloth.destroy()
  await new Promise((r) => setTimeout(r, 100))
  check(uploads.length === 0, `words that come for a screen let go are dropped (${uploads.length} uploads)`)
}

console.log('storefront signs (storefront-signs.ts)')
{
  const signs = await createStorefrontSigns(device, 'rgba8unorm', { painter })
  const spec = (id, title) => ({ id, title, category: 'coffee', kind: 'fascia', at: [0, 30, 100], hu: [15, 0, 0], hv: [0, 3.5, 0], normal: [0, 0, -1], both: false, style: { bg: '#222', ink: '#fff', accent: '#fc0', trim: '#888', font: 'clean', glow: false } })
  const view = { eye: [0, 2, 0], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.6 }
  uploads.length = 0
  signs.sync([spec('a', 'Caffe Trieste')])
  // The slot is freed and given to another shop before the first picture comes.
  signs.sync([spec('b', '金龍餐廳')])
  check(page.measureText === 0 && page.fillText === 0, `asking for signs lays out nothing on the page's thread (${page.measureText} measureText, ${page.fillText} fillText)`)
  check(!signs.prepare({ size: [1280, 720] }, view, [0, 1, 0], 1, 0), 'a sign whose picture has not come is not drawn')
  await until(() => uploads.length >= 1)
  await new Promise((r) => setTimeout(r, 50))
  check(uploads.length === 1 && uploads[0].source.said?.[0] === '金龍餐廳', `only the slot's new sign is uploaded (${uploads.map((u) => u.source.said?.join('|')).join(', ')})`)
  check(signs.prepare({ size: [1280, 720] }, view, [0, 1, 0], 1, 0) && signs.count === 1, 'once it came the sign is drawn')
  check(page.measureText === 0 && page.fillText === 0, 'nor once it came')
  signs.destroy()
}

console.log('a worker that fails')
{
  class Broken { constructor() { setTimeout(() => this.onerror?.({ message: 'it could not be fetched', preventDefault() {} }), 5) } postMessage() {} terminate() {} }
  const warned = [], warn = console.warn
  console.warn = (...a) => warned.push(a.join(' '))
  const all = await screens(device, 'rgba8unorm', workerPainter(() => new Broken()))
  const board = all.add({ pixels: [256, 128], style })
  uploads.length = 0
  board.show({ text: 'HELLO' })
  await until(() => warned.length > 0)
  board.show({ text: 'AGAIN' })
  await new Promise((r) => setTimeout(r, 20))
  console.warn = warn
  check(uploads.length === 1 && !(uploads[0].source instanceof Bitmap), `the sign keeps its ground (${uploads.length} upload, of its ground)`)
  check(warned.length === 1 && /worker that paints their words failed/.test(warned[0]), `it is said once on the console (${JSON.stringify(warned)})`)
  check(!board.showing.ready, 'its words are not said to be ready')
}

console.log('the worker as it is built')
{
  const src = readFileSync(new URL('../page/sign-words.ts', import.meta.url), 'utf8')
  const imports = [...src.matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1])
  check(imports.join() === './sign-paint.ts', `the worker imports only the painters (${imports.join(', ')})`)
  const paint = readFileSync(new URL('../page/sign-paint.ts', import.meta.url), 'utf8')
  check(![...paint.matchAll(/^import (?!type )/gm)].length, 'the painters import nothing at run time (no Wasm, no GPU)')
  check(/'sign-words': 'page\/sign-words\.ts'/.test(readFileSync(new URL('../sf/bundle.mjs', import.meta.url), 'utf8')), 'the release bundle builds the worker (sf/bundle.mjs)')
  for (const [file, name] of [['screens.ts', 'words'], ['storefront-signs.ts', 'paintSign']]) {
    const s = readFileSync(new URL(`../page/${file}`, import.meta.url), 'utf8')
    check(!/\.(measureText|fillText)\(/.test(s), `${file} lays out no words itself (its ${name} is the worker's)`)
  }
}

for (const t of threads) t.terminate()
finish()
