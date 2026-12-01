// Issue #334 item 2: `world.mjs` passes `core` as a getter to `blows(...)` and re-registers ghosts on hot swap.
// Verifies that a throw/collision after a core hot swap reaches the new core and fires `struck`.
//
//   node engine/test/blows-swap.mjs
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'

const corePath = fileURLToPath(new URL('../page/core.wasm', import.meta.url))
const worldUrl = new URL('../world.mjs', import.meta.url)

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (what, pred, ms = 8000) => {
  const start = Date.now()
  while (Date.now() - start < ms) {
    const v = pred()
    if (v) return v
    await wait(50)
  }
  return null
}

const w = new Worker(worldUrl, { workerData: { core: corePath } })
const pending = new Map()
const said = []
let nextId = 1
let readyResolve
const ready = new Promise((r) => { readyResolve = r })

w.on('message', (m) => {
  if (m.ready === true) readyResolve()
  if (m.id !== undefined && pending.has(m.id)) {
    const fn = pending.get(m.id)
    pending.delete(m.id)
    fn(m)
  }
  if (m.said?.text) said.push(m.said.text)
})

const ask = (msg) => new Promise((resolve) => {
  const id = nextId++
  pending.set(id, resolve)
  w.postMessage({ ...msg, id })
})

const RULE = `
on('start', (world) => {
  world.actor('pitcher', { name: 'Pitcher', at: [730, 4050] })
})
on('said', (world, e) => {
  if (e.text === 'throw') world.throw({ from: 'pitcher', at: e.by, speed: 250, size: 2, material: 'wood' })
})
on('struck', (world, e) => {
  world.actor('pitcher', { say: 'struck ' + e.whom.name + ' by ' + e.by.kind })
})
`

try {
  await ready

  // 1. Join a seat (`target`) and install the rule before the swap so its ghost lives in the initial core.
  const joined = await ask({ seat: { op: 'join', by: 'target', at: [700, 4050] } })
  check(!!joined.you, `target seat joined before swap (${joined.you?.at?.join(',') ?? joined.error})`)

  w.postMessage({ ask: { by: 'test', rule: { id: 'pitcher', name: 'Pitcher', source: RULE } } })
  await wait(400)

  // 2. Hot-swap the WASM core.
  const swapReady = await ask({ swap: corePath })
  check(!swapReady.ready?.error, `core hot swap instantiated cleanly (${swapReady.ready?.error || 'ok'})`)
  const swapped = await ask({ swapped: true })
  check(!swapped.swapped?.error, `core hot swap completed cleanly (${swapped.swapped?.error || 'ok'})`)

  // 3. Ask the rule to throw a ball at `target` AFTER the swap.
  // On main, `blows` captured the old `core` by value, so `world.throw` and `target`'s ghost stay on the discarded core.
  said.length = 0
  await ask({ seat: { op: 'say', by: 'target', text: 'throw' } })
  const hit = await until('struck after hot swap', () => said.find((t) => /^struck target by thrown/.test(t)), 5000)
  check(!!hit, `collision after hot swap reached the new core and fired struck (${hit ?? 'none'})`)
} finally {
  await w.terminate()
}

if (failures.length) {
  console.error(`\nblows-swap FAILED (${failures.length}):\n  - ${failures.join('\n  - ')}`)
  process.exit(1)
}
console.log('\nblows-swap: all checks passed')
