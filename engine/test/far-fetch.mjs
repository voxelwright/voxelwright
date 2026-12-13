// A far tile's bytes are received off the page's thread (#974). A Chrome trace of a night chase on the Ally had the
// far model's 30 responses a second read on the page's thread: 39 ms a second of `ResponseBodyLoader::
// DidFinishLoadingBody`, up to 14 ms in one frame. This runs the real unpack worker (page/far-unpack.ts) in a
// `worker_threads` thread with its own stand-in `fetch` over a fixed listing, and the page's side (page/far-fetch.ts)
// here with a `fetch` that fails the check if it is asked for a `.far` or a `.pack`. It shows that:
//   (a) the page's thread makes no fetch for a far tile or pack, and far.ts's `load` asks the fetcher, not `fetch`;
//   (b) the tiles arrive with the same header, faces and wire size as the old page-thread path;
//   (c) an aborted request delivers nothing, a pack other tiles share is not cut, and a reply after an abort is freed;
//   (d) a failed request is reported failed, with its status;
//   (e) the worker's pack cache keeps the phone's 16 MiB bound, and the planner's mirror of it follows evictions.
//
//   npm run core && node test/far-fetch.mjs
import { readFileSync } from 'node:fs'
import { Worker as NodeWorker } from 'node:worker_threads'
import { packFaces } from '../sf/far/codec.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const finish = () => {
  if (failures.length) { console.log(`\nfar-fetch: ${failures.length} failed`); process.exit(1) }
  console.log('\nfar-fetch: all passed')
  process.exit(0)
}

// (a), from the source: far.ts's `load` reads a tile through the worker's fetcher, never with `fetch` or the page's packs.
console.log('far.ts asks the worker for far tiles')
{
  const src = readFileSync(new URL('../page/far.ts', import.meta.url), 'utf8')
  const at = src.indexOf('const load = async (t: Tile, band: number)')
  const body = at < 0 ? '' : src.slice(at, src.indexOf('\n  }\n', at))
  check(body.length > 0, 'far.ts has its tile `load`')
  check(!/\bfetch\(/.test(body), '`load` makes no `fetch` on the page\'s thread')
  check(!/readPackedBytes/.test(src), 'far.ts reads no pack bytes on the page\'s thread (`readPackedBytes`)')
  check(/fetcher\.read\(/.test(body), '`load` asks the worker\'s fetcher (`fetcher.read`)')
}

let farFetch = null
try { farFetch = await import('../page/far-fetch.ts') } catch (e) { check(false, `page/far-fetch.ts loads (${e.code ?? e.message})`) }
if (!farFetch) finish()
const { farFetcher } = farFetch

// ── A fixed listing ──────────────────────────────────────────────────────────────────────────────────────────────
const enc = new TextEncoder()
const BASE = 'https://far.test/sf/releases/r1/'
/** A `.far` object: magic, header length, JSON header, then faces (grouped in 20 columns or interleaved). */
const farObject = (seed, faces, grouped) => {
  const head = enc.encode(JSON.stringify({ sections: [{ seed }], styles: [], sun: null, grouped }))
  const out = new Uint8Array(8 + head.length + faces * 20)
  out.set(enc.encode('VXFR'))
  new DataView(out.buffer).setUint32(4, head.length, true)
  out.set(head, 8)
  for (let i = 8 + head.length; i < out.length; i++) out[i] = (i * 2654435761 + seed * 97) >>> 24 & 255
  return out
}
/** A VXPK pack (page/pack.ts's layout). */
const vxpk = (members) => {
  const dir = {}
  let off = 0
  for (const [name, bytes] of Object.entries(members)) { dir[name] = [off, bytes.byteLength]; off += bytes.byteLength }
  const head = enc.encode(JSON.stringify(dir))
  const out = new Uint8Array(8 + head.length + off)
  out.set(enc.encode('VXPK'))
  new DataView(out.buffer).setUint32(4, head.length, true)
  out.set(head, 8)
  let at = 8 + head.length
  for (const bytes of Object.values(members)) { out.set(bytes, at); at += bytes.byteLength }
  return out
}
const objects = {
  a: farObject(1, 900, true),
  b: farObject(2, 700, false),
  c: farObject(3, 500, true),
  d: farObject(4, 300, false),
  e: farObject(5, 400, true),
}
// `e` is in the pack at another size than listed: the pack's copy is not trusted and its own object is fetched.
const eStale = farObject(6, 410, true)
const pack0 = `${BASE}packs/far0-0_0.pack`
const codecUrl = new URL('../page/brotli.wasm', import.meta.url)
const member = 'far/1/0_0.far', pack1 = BASE + 'packs/far1-0_0.pack'
const vertices = new Uint32Array([3, 9 << 16, 1, 2, 8, 1, 15 << 16, 1, 3, 4])
const delta = packFaces({ grouped: true, sections: [{ runs: [{ start: 0, count: 2, lods: [0, 2] }] }] }, new Uint8Array(vertices.buffer), true)
const served = {
  [codecUrl.href]: readFileSync(codecUrl),
  [pack1]: vxpk({ [member]: delta }),
  [BASE + member]: delta,
  [pack0]: vxpk({ 'far/0/0_0.far': objects.a, 'far/0/1_0.far': objects.b, 'far/0/4_0.far': eStale }),
  ...Object.fromEntries(Object.entries({ a: '0_0', b: '1_0', c: '2_0', d: '3_0', e: '4_0' }).map(([k, key]) => [`${BASE}far/0/${key}.far`, objects[k]])),
  [`${BASE}far/0/9_9.far`]: 500,
}
// Big packs for the cache bound: four of 6 MB, on a 16 MiB budget only two can be held.
const bigs = [0, 1, 2, 3].map((i) => `${BASE}packs/far0-big${i}.pack`)
for (const [i, url] of bigs.entries()) served[url] = vxpk({ [`far/0/big${i}.far`]: farObject(10 + i, 300_000, false) })
const asks = {
  a: { url: `${BASE}far/0/0_0.far`, pack: pack0, member: 'far/0/0_0.far', size: objects.a.byteLength },
  b: { url: `${BASE}far/0/1_0.far`, pack: pack0, member: 'far/0/1_0.far', size: -1 },
  c: { url: `${BASE}far/0/2_0.far`, pack: null, member: null, size: objects.c.byteLength },
  d: { url: `${BASE}far/0/3_0.far`, pack: `${BASE}packs/far0-missing.pack`, member: 'far/0/3_0.far', size: objects.d.byteLength },
  e: { url: `${BASE}far/0/4_0.far`, pack: pack0, member: 'far/0/4_0.far', size: objects.e.byteLength },
}

// ── The old path, on this thread: the page's pack cache, then the tile's own address, then the local unpack ───────
const serve = (log) => async (url, init) => {
  const href = String(url)
  log?.push(href)
  const body = served[href]
  if (init?.signal?.aborted) throw init.signal.reason
  if (body === undefined) return new Response(null, { status: 404 })
  if (typeof body === 'number') return new Response(null, { status: body })
  return new Response(body.slice())
}
const oldUnpack = (buf) => {
  const bytes = new Uint8Array(buf)
  const length = new DataView(buf).getUint32(4, true)
  const head = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + length)))
  let faces = bytes.subarray(8 + length)
  const n = faces.length / 20
  if (head.grouped) {
    const flat = new Uint8Array(faces.length)
    for (let j = 0; j < 20; j++) { const from = j * n; for (let i = 0; i < n; i++) flat[i * 20 + j] = faces[from + i] }
    faces = flat
  }
  return { head, faces }
}
const { readPackedBytes } = await import('../page/pack.ts')
globalThis.fetch = serve()
const old = {}
for (const [k, ask] of Object.entries(asks)) {
  const inPack = ask.pack ? await readPackedBytes(ask.pack, ask.member).then((b) => (b && (ask.size < 0 || b.byteLength === ask.size) ? b : null)) : null
  const raw = inPack ? inPack.buffer : await (await fetch(ask.url)).arrayBuffer()
  old[k] = { ...oldUnpack(raw), wire: raw.byteLength }
}

// ── From here the page's thread may not fetch a far tile or pack ───────────────────────────────────────────────
const pageFetches = []
globalThis.fetch = async (url) => {
  pageFetches.push(String(url))
  if (/\.(far|pack)(\?|$)/.test(String(url))) throw new Error(`page fetched ${url}`)
  return new Response(null, { status: 404 })
}

// The stand-in worker: page/far-unpack.ts in a real thread, its `fetch` over the listing, slow where a test asks.
const workerUrl = new URL('../page/far-unpack.ts', import.meta.url).href
const bootstrap = `
  import { parentPort, workerData } from 'node:worker_threads'
  const served = workerData.served
  const log = { fetches: [], aborted: [], copied: 0 }
  const slow = new Map()
  globalThis.fetch = async (url, init) => {
    const href = String(url)
    log.fetches.push(href)
    const wait = slow.get(href)
    if (wait) await new Promise((done, fail) => {
      const timer = setTimeout(done, wait)
      init?.signal?.addEventListener('abort', () => { clearTimeout(timer); log.aborted.push(href); fail(init.signal.reason) }, { once: true })
    })
    const body = served[href]
    if (body === undefined) return new Response(null, { status: 404 })
    if (typeof body === 'number') return new Response(null, { status: body })
    return new Response(body.slice())
  }
  globalThis.self = {
    onmessage: null,
    postMessage: (data, opts) => {
      const transfer = Array.isArray(opts) ? opts : opts?.transfer ?? []
      parentPort.postMessage(data, transfer)
      for (const b of transfer) if (!b.detached) log.copied++
    },
  }
  await import(${JSON.stringify(workerUrl)})
  parentPort.on('message', (data) => {
    if (data?.probe === 'log') parentPort.postMessage({ probe: { ...log } })
    else if (data?.probe === 'slow') { slow.set(data.url, data.ms); parentPort.postMessage({ probe: true }) }
    else globalThis.self.onmessage?.({ data })
  })
`
const raw = []
let holding = false
const held = []
let worker = null
class StandInWorker {
  constructor() {
    worker = this
    this.onmessage = null
    this.onerror = null
    this.node = new NodeWorker(bootstrap, { eval: true, workerData: { served } })
    this.node.on('message', (data) => {
      if (data?.probe) { this.probed?.(data.probe); return }
      raw.push(data)
      if (holding) { held.push(data); return }
      this.onmessage?.({ data })
    })
    this.node.on('error', (e) => this.onerror?.(e))
  }
  postMessage(data, transfer) { this.node.postMessage(data, transfer) }
  terminate() { void this.node.terminate() }
  probe(what, extra) { return new Promise((done) => { this.probed = done; this.node.postMessage({ probe: what, ...extra }) }) }
}
Object.assign(globalThis, { Worker: StandInWorker })

const PHONE = { packCache: 8, packBytes: 16 << 20 }
const fetcher = farFetcher(() => PHONE)
const same = (a, b) => a.byteLength === b.byteLength && a.every((v, i) => v === b[i])

console.log('\nthe same tiles as the old path, read in the worker')
for (const k of Object.keys(asks)) {
  const got = await fetcher.read(asks[k]).catch((e) => ({ error: e }))
  if (got.error) { check(false, `${k} arrives (${got.error.message})`); continue }
  check(JSON.stringify(got.head) === JSON.stringify(old[k].head) && same(got.faces, old[k].faces) && got.wire === old[k].wire,
    `${k}: header, ${got.faces.byteLength} bytes of faces and ${got.wire} on the wire as before`)
}
{
  const log = await worker.probe('log')
  check(log.fetches.filter((u) => u === pack0).length === 1, 'the worker fetched the shared pack once')
  check(log.fetches.includes(asks.d.url) && log.fetches.includes(asks.e.url), 'a missing pack and a member of another size fall back to the tile\'s own object')
  check(log.copied === 0, 'every buffer the worker posted was transferred, not copied')
  check(fetcher.hot(pack0) && !fetcher.hot(asks.d.pack), 'the planner sees the held pack hot and the missing one not')
}

{
  const ask = { url: BASE + member, pack: pack1, member, size: delta.length }
  const expect = new Uint8Array(new Uint32Array([...vertices.subarray(5), ...vertices.subarray(0, 5)]).buffer)
  const both = await Promise.all([fetcher.read(ask), fetcher.read({ ...ask, pack: null })])
  check(both.every(t => same(t.faces, expect)), 'packed and loose delta faces arrive interleaved, each starting from zero')
  check((await worker.probe('log')).fetches.filter(u => u === codecUrl.href).length === 1, 'one shared codec load in the worker')
}

console.log('\na failed request is reported failed')
for (const [what, url, status] of [['missing', `${BASE}far/0/8_8.far`, '404'], ['server error', `${BASE}far/0/9_9.far`, '500']]) {
  const r = await fetcher.read({ url, pack: null, member: null, size: -1 }).then(() => 'loaded', (e) => e.message)
  check(r === status, `a ${what} tile rejects with ${status} (got ${r})`)
}

console.log('\nan aborted request delivers nothing')
{
  // Mid-fetch: its own fetch is aborted in the worker and no reply is posted.
  await worker.probe('slow', { url: asks.c.url, ms: 400 })
  const before = raw.length
  const ac = new AbortController()
  const p = fetcher.read(asks.c, ac.signal).then(() => 'loaded', (e) => e.name)
  setTimeout(() => ac.abort(), 30)
  check(await p === 'AbortError', 'the read rejects with an AbortError')
  await new Promise((done) => setTimeout(done, 500))
  const log = await worker.probe('log')
  check(log.aborted.includes(asks.c.url), 'the worker\'s fetch was aborted')
  check(raw.length === before, 'nothing came back from the worker for it')
}
{
  // Mid-pack: the pack other tiles share is not cut, and the next tile in it needs no second pack fetch.
  const pack = bigs[0]
  await worker.probe('slow', { url: pack, ms: 200 })
  const ac = new AbortController()
  const p = fetcher.read({ url: `${BASE}far/0/big0.far`, pack, member: 'far/0/big0.far', size: -1 }, ac.signal).then(() => 'loaded', (e) => e.name)
  setTimeout(() => ac.abort(), 30)
  check(await p === 'AbortError', 'a tile aborted while its pack comes rejects')
  await worker.probe('slow', { url: pack, ms: 0 })
  const again = await fetcher.read({ url: `${BASE}far/0/big0.far`, pack, member: 'far/0/big0.far', size: -1 }).then((t) => t.faces.byteLength, (e) => e.message)
  const log = await worker.probe('log')
  check(again === 300_000 * 20 && !log.aborted.includes(pack) && log.fetches.filter((u) => u === pack).length === 1, 'the shared pack was not cut, and came once')
}
{
  // After the reply: the reply is dropped and its buffer freed on the page.
  holding = true
  const ac = new AbortController()
  const p = fetcher.read(asks.a, ac.signal).then(() => 'loaded', (e) => e.name)
  while (!held.length) await new Promise((done) => setTimeout(done, 5))
  ac.abort()
  const late = held.shift()
  worker.onmessage({ data: late })
  check(await p === 'AbortError', 'a read aborted after its reply was posted rejects')
  check(late.buf.detached === true, 'the late reply\'s buffer was freed')
  holding = false
}

console.log('\nthe worker\'s pack cache keeps the phone\'s bound')
{
  for (const [i, pack] of bigs.entries()) await fetcher.read({ url: `${BASE}far/0/big${i}.far`, pack, member: `far/0/big${i}.far`, size: -1 })
  const hot = bigs.map((u) => fetcher.hot(u))
  check(hot.filter(Boolean).length <= 2 && !hot[0] && hot[3], `16 MiB holds two 6 MB packs, the oldest evicted (hot: ${hot.map(Number).join('')})`)
}

check(pageFetches.filter((u) => /\.(far|pack)(\?|$)/.test(u)).length === 0, `the page's thread fetched no far tile or pack (${pageFetches.length} fetches)`)
worker.terminate()
finish()
