// @ts-nocheck
// SPIKE (#2447, hosting): world.mjs in a Worker of the host's page. Its data comes first, then the module is run.
import { begin } from './node.ts'
// In a Worker started by a Worker requestAnimationFrame is there and throws (NotSupportedError, Chromium 158): page/bay/ingest.ts
// calls it before each tile after the fourth, so those never came. Node has none, and takes a timer there; so does this.
self.requestAnimationFrame = undefined
// For the measurements alone: how much the world's core holds, and how late this Worker's clock runs.
const cores = [], made = WebAssembly.instantiate, began = performance.now(), says = new BroadcastChannel('hosted-world')
WebAssembly.instantiate = async (...a) => { const r = await made(...a); const x = (r.instance ?? r).exports; if (x.memory) { cores.push(x.memory); says.postMessage({ core: performance.now() - began }) } return r }
let last = performance.now(), late = [], told = last
setInterval(() => {
  const now = performance.now(); late.push(now - last); last = now
  if (now - told < 1000) return
  late.sort((a, b) => a - b)
  says.postMessage({ at: performance.timeOrigin + now, wasm: cores.reduce((n, m) => n + m.buffer.byteLength, 0), ticks: late.length, p50: late[late.length >> 1], p99: late[Math.floor(late.length * 0.99)], worst: late.at(-1) })
  late = []; told = now
}, 16)
self.addEventListener('message', async (e) => {
  begin(e.data.begin)
  try { await import('../../world.mjs'); says.postMessage({ ready: Math.round(performance.timeOrigin + performance.now()), took: performance.now() - began }) } catch (err) { setTimeout(() => { throw err }) }
}, { once: true })
