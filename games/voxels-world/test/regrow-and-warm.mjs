// A Bay tile that lands on a page core regrows what its solver kept there (#398 box 4), the page's wasm views all go
// through `wasmView` (#398 box 9), and a sector can be made ahead of a blast (#259). Pure Node, no GPU or browser.
//
//   1. mover.ts: a tile that lands (bay.ts `setTaken`) calls `world_regrow` on that core, 96 cells past each edge, as
//      the world's process does (world.mjs `taken`); worker.ts, whose cores have no solver or paths, does not.
//   2. main.ts registers the same `setTaken` for the page's own core.
//   3. No raw `new XArray(core.memory.buffer, ...)` view is left in mover, worker, main, bay or fine-core.
//   4. The real core: `world_regrow` before any solver makes none and grows no memory; `world_warm_sector` keeps a
//      mixed sector, and a second warm of it is a hit; a blast on sectors warmed ahead is quicker than one on cold
//      sectors (printed, cold against warm). What warming the 26 sectors round the last blast does for the next one is
//      printed too: a blast already keeps them, so it does nothing.
//
//   node test/regrow-and-warm.mjs
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const page = new URL('../../../engine/page/', import.meta.url)
const game = new URL('../places/sf/', import.meta.url)
const source = (name) => readFileSync(new URL(name, name.startsWith('main') ? game : page), 'utf8')
const until = async (ok, ms = 1000) => { const end = Date.now() + ms; while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 2)); return ok() }

/** A fake `self` for a worker module. */
const fakeSelf = () => {
  const me = { posted: [], closed: false, onmessage: null, addEventListener() {}, postMessage(msg) { me.posted.push(msg) }, close() { me.closed = true } }
  return me
}
/** A core that opens: every export answers 0, and `memory` is real. */
const fakeOpened = () => {
  const memory = new WebAssembly.Memory({ initial: 2 })
  return new Proxy({}, { get: (_, name) => name === 'memory' ? memory : typeof name !== 'string' || name === 'then' ? undefined : () => 0, has: () => true })
}
const boot = async (path, tag) => {
  const self = fakeSelf()
  globalThis.self = self
  await import(`${path}?case=${tag}`)
  return self
}

const realFetch = globalThis.fetch, realInstantiate = WebAssembly.instantiateStreaming
try {
  // ── 1. mover.ts and worker.ts ──
  console.log('1. a Bay tile that lands on the mover\'s core regrows it; a sector maker\'s does not')
  {
    globalThis.fetch = () => Promise.resolve(new Response(new Uint8Array(0)))
    WebAssembly.instantiateStreaming = async () => ({ instance: { exports: fakeOpened() } })
    // The mover first, then a sector maker: bay.ts is one module here, so a maker that registered its own `setTaken`
    // would be the one a landing tile calls.
    await boot('../../../engine/page/mover.ts', 'regrow')
    await boot('../../../engine/page/worker.ts', 'regrow')
    const bay = await import('../../../engine/page/bay.ts')

    // One fine tile of 2,500 cells at (0, 0), as bay-wasm-camera.mjs serves it.
    const pack = (() => {
      const head = Int32Array.from([0x3159_4142, 0, 0, 2500, 2500, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), g = Int16Array.from([100, 100, 100, 100])
      const out = new Uint8Array(head.byteLength + g.byteLength)
      out.set(new Uint8Array(head.buffer), 0); out.set(new Uint8Array(g.buffer), head.byteLength)
      return out
    })()
    const sha = (b) => createHash('sha256').update(b).digest('hex')
    const manifest = Buffer.from(JSON.stringify({ version: 1, frame: '10n4250', levels: [{ level: 0, size: 2500, gstep: 10, tiles: { '0_0': { path: 'tiles/0/0_0.bay', bytes: pack.byteLength, sha256: sha(pack) } }, sea: [] }, { level: 1, size: 10000, gstep: 20, tiles: {}, sea: [] }, { level: 2, size: 40000, gstep: 160, tiles: {}, sea: [] }], names: {}, credits: ['test'] }))
    const pointer = Buffer.from(JSON.stringify({ version: 1, release: sha(manifest), manifest: 'manifest.json' }))
    const read = async (url) => {
      const path = new URL(String(url)).pathname
      if (path.endsWith('/current.json')) return new Response(pointer)
      if (path.endsWith('/manifest.json')) return new Response(manifest)
      if (path.endsWith('/tiles/0/0_0.bay')) return new Response(pack)
      return new Response('', { status: 404 })
    }
    await bay.hold({ pointer: 'https://test.local/current.json', read, heroes: [], squares: null })
    const regrown = []
    const core = { memory: new WebAssembly.Memory({ initial: 2 }), bay_room: () => 0, bay_load: () => 1, bay_marks: () => 0, bay_kerbs: () => 0, bay_bridges: () => 0, bay_begin: () => {}, bay_drop: () => 1, bay_hero: () => 1, bay_landmarks: () => {}, world_regrow: (...box) => regrown.push(box) }
    const unheld = await bay.ground(core, 100, 100, 200, 200, 1, 1000)
    await until(() => regrown.length > 0, 300)
    check(unheld === null, `the tile lands (${String(unheld)})`)
    check(regrown.length === 1 && JSON.stringify(regrown[0]) === JSON.stringify([-96, -96, 2596, 2596]), `the core that took it regrows 96 cells past each edge (${JSON.stringify(regrown)})`)
    const worker = source('worker.ts')
    check(!/setTaken|world_regrow/.test(worker), 'worker.ts neither registers setTaken nor calls world_regrow (its cores have no solver or paths)')
  }
  globalThis.fetch = realFetch
  WebAssembly.instantiateStreaming = realInstantiate

  // ── 2. main/boot.ts ──
  console.log('2. main/boot.ts regrows the page\'s core where a tile lands')
  {
    const mainBoot = source('main/boot.ts')
    const hooks = [...mainBoot.matchAll(/setTaken\(\(c, x0, z0, size\) => \{([^{}]+)\}\)/g)]
    const body = hooks[0]?.[1] ?? ''
    const regrow = body.match(/\(c as Core\)\.world_regrow\?\.\(x0 - 96, z0 - 96, x0 \+ size \+ 96, z0 \+ size \+ 96\)/g) ?? []
    check(hooks.length === 1 && regrow.length === 1, 'main/boot.ts regrows the ±96 cell margin once on arrival')
    check(/grassGroundArrived\(x0, z0, size\)/.test(body), 'the same tile invalidates grass sampled before the pavement arrived')
  }

  // ── 3. Views ──
  console.log('3. every view of a core\'s memory goes through wasmView')
  const mainSubs = readdirSync(new URL('main/', game)).filter((f) => f.endsWith('.ts')).sort().map((f) => `main/${f}`)
  const baySubs = readdirSync(new URL('bay/', page)).filter((f) => f.endsWith('.ts')).sort().map((f) => `bay/${f}`)
  for (const name of ['mover.ts', 'worker.ts', 'main.ts', ...mainSubs, 'bay.ts', ...baySubs, 'fine-core.ts']) {
    const raw = source(name).match(/new \w+Array\([^)]*memory\.buffer,/g) ?? []
    check(raw.length === 0, `${name}: no raw view at a signed offset (${raw.length}${raw.length ? `: ${raw[0]}` : ''})`)
  }

  // ── 4. The real core ──
  console.log('4. the core: world_regrow makes no solver, world_warm_sector keeps a sector ahead of a blast')
  {
    const bytes = await readFile(new URL('core.wasm', page)).catch(() => null)
    check(bytes !== null, 'page/core.wasm is built (npm run core)')
    if (bytes) {
      const fresh = async () => (await WebAssembly.instantiate(bytes, {})).instance.exports
      const c = await fresh()
      // (the instance itself is made on the first call that reads it: that growth is not the regrow's)
      c.core_mem_stat(2)
      const before = c.memory.buffer.byteLength
      c.world_regrow(600, 4000, 800, 4150)
      check(c.memory.buffer.byteLength === before && c.core_mem_stat(5) === 0, `a regrow before any solver grows no memory (${before} -> ${c.memory.buffer.byteLength} bytes)`)
      check(typeof c.world_warm_sector === 'function', 'the core exports world_warm_sector')
      if (typeof c.world_warm_sector === 'function') {
        const x = 700, z = 4070, g = c.ground_at(x, z)
        const [sx, sy, sz] = [x, g, z].map((v) => Math.floor(v / 64))
        const first = c.world_warm_sector(sx, sy, sz)
        check(first === 1 && c.core_mem_stat(5) === 1, `the sector the ground's top crosses is kept (${first} kept, stat 5 = ${c.core_mem_stat(5)})`)
        check(c.world_warm_sector(sx, sy, sz) === 1, 'a second warm of it keeps nothing more')

        // A rocket's blast (combat-tools.ts ROCKET_RADIUS) on a spot the solver has not made, against the same blast
        // after the sectors round it were warmed. Each on a fresh core, after a blast far off so the code is warm.
        const RADIUS = 40, TRIES = 3
        const blastAt = async (warm) => {
          const k = await fresh()
          k.world_budget(0, 64, 320, 2000)
          const far = k.ground_at(3000, 9000); k.bodies_blast(3000, far, 9000, RADIUS, -1, 0)
          let most = 0, warmMs = 0
          if (warm) for (let dx = -2; dx <= 2; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -2; dz <= 2; dz++) {
            const t = performance.now(); k.world_warm_sector(sx + dx, sy + dy, sz + dz); const ms = performance.now() - t
            warmMs += ms; most = Math.max(most, ms)
          }
          const t = performance.now(); k.bodies_blast(x, g, z, RADIUS, -1, 0)
          return { ms: performance.now() - t, warmMs, most }
        }
        let cold = Infinity, warm = Infinity, warmMs = 0, most = 0
        for (let i = 0; i < TRIES; i++) {
          cold = Math.min(cold, (await blastAt(false)).ms)
          const w = await blastAt(true)
          if (w.ms < warm) ({ ms: warm, warmMs, most } = w)
        }
        console.log(`  cold blast ${cold.toFixed(1)} ms, after its 75 sectors were warmed ${warm.toFixed(1)} ms (warming took ${warmMs.toFixed(1)} ms, at most ${most.toFixed(2)} ms a sector; best of ${TRIES})`)
        check(warm < cold, `a blast on warmed sectors is quicker than on cold ones (${warm.toFixed(1)} < ${cold.toFixed(1)} ms)`)

        // What the brief's idle pre-warmer would have done: the 26 sectors round the last blast, then the next blast
        // one sector over. Printed only.
        const next = async (warm26) => {
          const k = await fresh()
          k.world_budget(0, 64, 320, 2000)
          const far = k.ground_at(3000, 9000); k.bodies_blast(3000, far, 9000, RADIUS, -1, 0)
          k.bodies_blast(x, g, z, RADIUS, -1, 0)
          const kept = k.core_mem_stat(5)
          if (warm26) for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) if (dx || dy || dz) k.world_warm_sector(sx + dx, sy + dy, sz + dz)
          const x2 = x + 64, z2 = z + 20, g2 = k.ground_at(x2, z2), t = performance.now()
          k.bodies_blast(x2, g2, z2, RADIUS, -1, 0)
          return { ms: performance.now() - t, added: k.core_mem_stat(5) - kept }
        }
        let plain = Infinity, ring = Infinity
        for (let i = 0; i < TRIES; i++) { plain = Math.min(plain, (await next(false)).ms); ring = Math.min(ring, (await next(true)).ms) }
        console.log(`  next blast one sector over: ${plain.toFixed(1)} ms; with the last blast's 26 neighbours warmed first ${ring.toFixed(1)} ms (the last blast already kept them)`)
      }
    }
  }
} catch (e) {
  check(false, `ran to the end (${String(e?.stack ?? e).split('\n').slice(0, 3).join(' | ')})`)
} finally {
  globalThis.fetch = realFetch
  WebAssembly.instantiateStreaming = realInstantiate
}

console.log(failures.length ? `FAILED: ${failures.length} check(s)` : 'regrow-and-warm: all checks passed')
process.exit(failures.length ? 1 : 0)
