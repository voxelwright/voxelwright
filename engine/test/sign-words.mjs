// A sign's words are laid out and painted off the page's thread (#958). On a ROG Ally (AMD APU, Linux, Chrome) a night
// chase had a 70.7 ms frame of which `measureText` was 40.3 ms: a towed banner's words (screens.ts `show`), the
// system's font fallback paid again for each character it had not met (CJK and emoji took 42 to 45 ms the first time).
// Storefront signs (storefront-signs.ts `paintSign`) cost 7 to 8 ms a frame the same way, a person's first plate with
// Chinese and emoji 53 ms (people.ts), and a rooftop logo sharpened as the eye came near 31.7 ms, 19.7 of it one
// `drawImage` (boards.ts, logos.ts `sign`). This runs the real sign worker (page/sign-words.ts) in a `worker_threads`
// thread with a stand-in canvas, and the page's side (screens.ts, storefront-signs.ts, people.ts `plateSheet`) here on
// a stand-in GPU device with a canvas that counts every `measureText`, `fillText` and `drawImage`. It shows that:
//   (a) showing words, a plate or a logo makes no `measureText`, `fillText` or `drawImage` call on the page's thread,
//       before or after they come;
//   (b) the picture that comes is uploaded once, and a blank screen shows its ground until it does;
//   (c) words shown again before the first answer came show only the second (a storefront slot given to another
//       sign before its picture came shows only the new sign's; a plate's slot given to another plate, or a plate
//       nobody is shown with any more, drops its answer; a logo sharpened twice shows only the sharper);
//   (d) a worker that fails leaves the sign's ground (a plate's slot empty) and says so once on the console;
//   (e) a billboard's real picture is fetched, read and brought to size in the worker, other pictures come meanwhile,
//       and one that does not come is set in type;
//   (f) the worker's canvas is kept in memory (`willReadFrequently`, #942), it imports no Wasm, and the release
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
const page = { measureText: 0, fillText: 0, drawImage: 0 }
const onPage = () => `${page.measureText} measureText, ${page.fillText} fillText, ${page.drawImage} drawImage`
const quiet = () => page.measureText === 0 && page.fillText === 0 && page.drawImage === 0
const pen = () => new Proxy({
  fillStyle: '', strokeStyle: '', font: '', textAlign: '', textBaseline: '', lineWidth: 1, globalAlpha: 1,
  measureText: (t) => { page.measureText++; return { width: String(t).length * 8 } },
  fillText: () => { page.fillText++ },
  drawImage: () => { page.drawImage++ },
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
      const pixels = (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) })
      const pen = (opts) => new Proxy({ fillStyle: '', font: '', said: [], drew: [], opts,
        measureText(t) { return { width: String(t).length * 8 } }, fillText(t) { this.said.push(t) },
        drawImage(from, x, y, w, h) { this.drew.push([from.width, from.height, w, h]) },
        createImageData: pixels, getImageData: (x, y, w, h) => pixels(w, h),
        createLinearGradient: () => ({ addColorStop() {} }) }, { get: (o, k) => (k in o ? o[k] : () => {}) })
      globalThis.Path2D = class { constructor(d) { this.d = d } }
      globalThis.OffscreenCanvas = class {
        constructor(w, h) { this.width = w; this.height = h; made.push(this) }
        getContext(kind, opts) { return (this.pen ??= pen(opts)) }
        transferToImageBitmap() { const p = this.pen, b = { width: this.width, height: this.height, said: p.said, drew: p.drew, opts: p.opts, canvases: made.length }; p.said = []; p.drew = []; return b }
      }
      globalThis.self = { postMessage: (m) => parentPort.postMessage(m) }
      // The site: pictures under /slow come once a later one has been painted, and /gone has none.
      globalThis.fetch = async (url) => { if (url.includes('/slow')) await new Promise((r) => setTimeout(r, 60)); return { ok: !url.includes('/gone'), status: 404, blob: async () => ({ url }) } }
      globalThis.createImageBitmap = async (blob, o) => ({ width: o.resizeWidth, height: o.resizeHeight, photo: blob.url, said: [], drew: [], canvases: made.length })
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
  mods = await Promise.all([import('../page/sign-paint.ts'), import('../page/screens.ts'), import('../page/storefront-signs.ts'), import('../page/people.ts')])
} catch (e) { check(false, `page/sign-paint.ts, screens.ts, storefront-signs.ts and people.ts load (${e.code ?? e.message})`); finish() }
const [{ workerPainter }, { screens }, { createStorefrontSigns }, { plateSheet }] = mods
if (typeof plateSheet !== 'function') { check(false, 'people.ts has a plate sheet (plateSheet) whose plates the sign worker paints'); finish() }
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
  check(quiet(), `showing words lays out nothing on the page's thread (${onPage()})`)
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
  check(quiet(), `nor once they came (${onPage()})`)
  // A screen given another picture, then let go, before its words came: nothing more is uploaded.
  uploads.length = 0
  cloth.show({ text: 'LATE' })
  cloth.destroy()
  await new Promise((r) => setTimeout(r, 100))
  check(uploads.length === 0, `words that come for a screen let go are dropped (${uploads.length} uploads)`)
}

console.log('a billboard\'s real picture (ad-boards.ts)')
{
  const ad = { text: 'Ship it', ground: ['#101010'], ink: '#ffffff', by: 'Co' }, came = []
  const paint = (w, photo) => painter.paint({ w, h: 40, ad, ...(photo ? { photo } : {}) }).then((b) => (came.push(w), b))
  const [slow, typed, gone] = await Promise.all([paint(300, 'http://x/slow.webp'), paint(200), paint(100, 'http://x/gone.webp')])
  check(slow.photo === 'http://x/slow.webp' && slow.width === 300 && slow.height === 40 && !slow.said.length, `the picture comes at the size it was asked for, with nothing set in type (${JSON.stringify(slow)})`)
  check(!typed.photo && typed.said.join(' ').includes('Ship'), `an ad without one is set in type (${JSON.stringify(typed.said)})`)
  check(!gone.photo && gone.said.join(' ').includes('Ship'), `and so is one whose picture does not come (${JSON.stringify(gone.said)})`)
  check(came.at(-1) === 300, `a picture on its way holds up no other (${came})`)
  check(quiet(), `none of it on the page's thread (${onPage()})`)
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
  check(quiet(), `asking for signs lays out nothing on the page's thread (${onPage()})`)
  check(!signs.prepare({ size: [1280, 720] }, view, [0, 1, 0], 1, 0), 'a sign whose picture has not come is not drawn')
  await until(() => uploads.length >= 1)
  await new Promise((r) => setTimeout(r, 50))
  check(uploads.length === 1 && uploads[0].source.said?.[0] === '金龍餐廳', `only the slot's new sign is uploaded (${uploads.map((u) => u.source.said?.join('|')).join(', ')})`)
  check(signs.prepare({ size: [1280, 720] }, view, [0, 1, 0], 1, 0) && signs.count === 1, 'once it came the sign is drawn')
  check(quiet(), 'nor once it came')
  signs.destroy()

  let flag = -1
  const gpu = { ...device, queue: { ...device.queue, writeBuffer(buffer, offset, words, start = 0) {
    if (offset === 0 && words.length === 20 && words[3] === -2) flag = words[19]
    if (offset === 19 * 4) flag = words[start]
  } } }
  const pending = Promise.withResolvers()
  const fit = await createStorefrontSigns(gpu, 'rgba8unorm', { painter: {
    paint: ({ sign }) => sign.title === 'Broken' ? Promise.reject(Error('missing font')) : pending.promise,
  } })
  const show = id => {
    const data = new Float32Array(20)
    data[3] = -2
    fit.sync([spec(id, id)], { originX: 0, originZ: 0, data, fascias: new Map([[id,19]]) })
    fit.prepare({ size: [1280, 720] }, view, [0, 1, 0], 1, 0)
  }
  show('Broken')
  await Promise.resolve()
  show('Broken')
  check(flag === 0 && fit.count === 0, 'a failed sign retains its fascia ornament across a refresh')
  show('Waiting')
  check(flag === 0 && fit.count === 0, 'a pending sign retains its fascia ornament')
  pending.resolve(new Bitmap({}))
  await Promise.resolve()
  fit.prepare({ size: [1280, 720] }, view, [0, 1, 0], 1, 0)
  check(flag === 1 && fit.count === 1, 'only drawable lettering replaces the ornament')
  show('Waiting')
  check(flag === 1, 'a geometry refresh keeps the lettering on its fascia')
  fit.destroy()
}

console.log('people\'s name and speech plates (people.ts plateSheet)')
{
  const sent = []
  const sheet = (slots, asks, by = painter) => plateSheet({ painter: by, slots, size: [512, 128], asks, upload: (bitmap, slot) => sent.push({ bitmap, slot }) })
  // Asked for in one frame, the people still there frame after frame (each `want`s their plate every frame).
  const frames = async (s, wants, ok, ms = 5000) => { const end = Date.now() + ms; do { s.frame(); for (const w of wants) w(); await new Promise((r) => setTimeout(r, 5)) } while (!ok() && Date.now() < end); return ok() }
  const plates = sheet(4, 1)
  plates.frame()
  const first = plates.want(1, '美玲', 'hi 🙂 你好'), second = plates.want(2, 'Bo', '')
  check(first === null && second === null, 'a new plate is not shown the frame it is asked for')
  check(quiet(), `asking for a plate lays out nothing on the page's thread (${onPage()})`)
  let mei = null, bo = null
  await frames(plates, [() => (mei = plates.want(1, '美玲', 'hi 🙂 你好')), () => (bo = plates.want(2, 'Bo', ''))], () => mei && bo)
  check(sent.length === 2 && sent[0].bitmap.said.join('|') === '美玲|hi 🙂 你好' && sent[1].bitmap.said.join('|') === 'Bo', `the cap is on asks, one a frame here; each plate's picture is uploaded once, in its own slot (${sent.map((u) => `${u.slot}:${u.bitmap.said.join('|')}`).join(', ')})`)
  check(mei?.slot === sent[0].slot && mei.wide > 0 && mei.tall > 0 && mei.wide <= 512 && mei.tall <= 128, `it is shown once it came, at its size within the slot (${JSON.stringify(mei)})`)
  check(sent.every((u) => u.bitmap.closed && u.bitmap.opts?.willReadFrequently === true), 'each picture is let go once uploaded, and was painted on a canvas kept in memory')
  check(quiet(), `nor once they came (${onPage()})`)
  // She speaks again: her own last plate is shown while the new one comes, and nobody else's ever.
  plates.frame()
  const meanwhile = plates.want(1, '美玲', 'bye'), stranger = plates.want(3, 'Cy', 'yo')
  check(meanwhile?.slot === mei.slot, `a person whose words change shows their last plate while the new one comes (${JSON.stringify(meanwhile)})`)
  check(stranger === null, 'someone never shown with a plate shows none while theirs comes')
  check(plates.want(1, 'Zed', 'hey') === null, 'nor does someone who shares her seed but not her name (presence.ts gives a visitor the seed of their name)')
  let bye = null
  await frames(plates, [() => (bye = plates.want(1, '美玲', 'bye'))], () => bye && bye.slot !== mei.slot)
  check(sent.at(-1)?.bitmap.said.join('|') === '美玲|bye' && bye?.slot === sent.at(-1).slot, 'then their new plate, from its own slot')
  // A plate nobody is shown with by the time it comes is dropped; so is one whose slot went to another plate.
  const before = sent.length
  const gone = sheet(4, 1)
  gone.frame(); gone.want(7, 'Dee', 'later'); gone.frame(); gone.frame()
  const one = sheet(1, 1)
  one.frame(); one.want(8, 'Eve', 'first')
  let fay = null
  await frames(one, [() => (fay = one.want(9, 'Fay', 'second'))], () => fay)
  const late = sent.slice(before)
  check(late.length === 1 && late[0].bitmap.said.join('|') === 'Fay|second', `answers for a person gone, or a slot given to another plate, are dropped (${late.map((u) => u.bitmap.said.join('|')).join(', ')})`)
  // A worker that fails: no plate, nothing uploaded, said once, and not asked again.
  class Broken { constructor() { setTimeout(() => this.onerror?.({ message: 'it could not be fetched', preventDefault() {} }), 5) } postMessage() {} terminate() {} }
  const warned = [], warn = console.warn
  console.warn = (...a) => warned.push(a.join(' '))
  const lost = sheet(4, 4, workerPainter(() => new Broken())), at = sent.length
  let shown = 0
  await frames(lost, [() => { if (lost.want(10, 'Gil', 'hello')) shown++ }], () => warned.length > 0)
  await frames(lost, [() => { if (lost.want(10, 'Gil', 'hello')) shown++ }], () => false, 50)
  console.warn = warn
  check(shown === 0 && sent.length === at, `a worker that fails leaves the plate's slot empty (${shown} shown, ${sent.length - at} uploaded)`)
  check(warned.length === 1 && /worker that paints their words failed/.test(warned[0]), `it is said once on the console (${JSON.stringify(warned)})`)
}

console.log('a rooftop logo sharpened as the eye comes near (boards.ts, logos.ts sign)')
{
  const jobs = []
  const all = await screens(device, 'rgba8unorm', { ...painter, paint: (job) => { jobs.push(job.logo?.seen?.join() ?? 'whole'); return painter.paint(job) } })
  const roof = all.add({ pixels: [512, 576], both: true, style: { ground: '#000', ink: '#fff', glows: true } })
  uploads.length = 0
  roof.painted({ logo: { mark: 'github', legs: 64 } })
  roof.painted({ logo: { mark: 'github', legs: 64, seen: [40, 40] } }, true)
  roof.painted({ logo: { mark: 'github', legs: 64, seen: [90, 90] } }, false)
  check(quiet(), `sharpening a logo draws nothing on the page's thread (${onPage()})`)
  check(uploads.length === 0 && !roof.crisp, 'it shows what it showed (clear, at first) until its picture comes')
  await until(() => roof.showing.ready)
  await new Promise((r) => setTimeout(r, 50))
  check(jobs.join(' ') === 'whole 90,90' && uploads.length === 2, `asked three times while the first was painted, the worker paints the first and the last, and each is uploaded once (painted ${jobs.join(' ')}; ${uploads.length} uploads)`)
  const last = uploads.at(-1)?.source
  check(last instanceof Bitmap && last.drew.length === 1 && last.drew[0].join() === '90,90,512,512', `the last is the sharper one, the mark drawn at the size it is seen and laid over the picture in the worker (${JSON.stringify(last?.drew)})`)
  check(last?.closed === true && last.opts?.willReadFrequently === true, 'it is let go once uploaded, painted on a canvas kept in memory')
  check(roof.crisp === false, 'sampled smooth: the picture that landed was drawn over ART pixels tall')
  uploads.length = 0
  roof.painted({ logo: { mark: 'twitch', legs: 0, seen: [20, 20] } }, true)
  await until(() => uploads.length > 0)
  check(roof.crisp === true && uploads[0].source.drew[0]?.join() === '20,20,512,576', `a picture of pixel art is sampled nearest-neighbour once it lands (${JSON.stringify(uploads[0]?.source.drew)})`)
  check(quiet(), `nor once they came (${onPage()})`)
  roof.destroy()
  // Coming nearer: a sharper picture asked every frame, each before the worker has answered the last. Each answer
  // lands as it comes (the sign is never left clear, or on its first picture, until the eye stops).
  const waiting = []
  const slow = { paint: (job) => new Promise((resolve) => waiting.push({ job, resolve })) }
  const near = (await screens(device, 'rgba8unorm', slow)).add({ pixels: [256, 256], style: { ground: '#000', ink: '#fff' } })
  uploads.length = 0
  const settle = () => new Promise((r) => setTimeout(r, 0))
  near.painted({ logo: { mark: 'x', legs: 0, seen: [8, 8] } }, true)
  let during = 0
  for (let px = 16; px <= 160; px += 8) {
    near.painted({ logo: { mark: 'x', legs: 0, seen: [px, px] } }, px < 64)
    const { job, resolve } = waiting.shift()
    resolve(new Bitmap({ seen: job.logo.seen[0] }))
    await settle()
    during = uploads.length
  }
  waiting.shift()?.resolve(new Bitmap({ seen: 160 }))
  await settle()
  const sizes = uploads.map((u) => u.source.seen)
  check(during === 19 && sizes.join() === Array.from({ length: 20 }, (_, i) => 8 + 8 * i).join(), `each picture lands as it comes while the eye nears, and the last once it stops (${during} landed during, sizes ${sizes.join(' ')})`)
  check(near.crisp === false && near.showing.ready, 'the last is the one shown, sampled as it asked')
  near.destroy()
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
  check(imports.join() === './ad-paint.ts,./logos.ts,./sign-paint.ts', `the worker imports only the painters (${imports.join(', ')})`)
  for (const file of ['ad-paint.ts', 'sign-paint.ts', 'logos.ts']) {
    const paint = readFileSync(new URL(`../page/${file}`, import.meta.url), 'utf8')
    check(![...paint.matchAll(/^import (?!type )/gm)].length, `${file} imports nothing at run time (no Wasm, no GPU, no DOM)`)
  }
  check(/'sign-words': 'page\/sign-words\.ts'/.test(readFileSync(new URL('../sf/bundle.mjs', import.meta.url), 'utf8')), 'the release bundle builds the worker (sf/bundle.mjs)')
  for (const [file, name] of [['screens.ts', 'words'], ['storefront-signs.ts', 'paintSign'], ['people.ts', 'plates'], ['boards.ts', 'logos']]) {
    const s = readFileSync(new URL(`../page/${file}`, import.meta.url), 'utf8')
    check(!/\.(measureText|fillText)\(/.test(s), `${file} lays out no words itself (its ${name} are the worker's)`)
  }
  const boards = readFileSync(new URL('../page/boards.ts', import.meta.url), 'utf8')
  check(!/\bsign as signOf\b|\bsign\b[^\n]*from '\.\/logos\.ts'/.test(boards.match(/^import .* from '\.\/logos\.ts'/m)?.[0] ?? '') && /\.painted\(\{ logo:/.test(boards), 'boards.ts asks the worker for its logos (screen.painted), and draws none itself')
}

for (const t of threads) t.terminate()
finish()
